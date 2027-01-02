import { clearRememberedProject, readLastProjectId, rememberProject } from './state/last-project';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { UserCircle } from 'lucide-react';
import { Button as UiButton } from '@multimodal-canvas/ui';

import {
  apiFetch,
  getAuthSessionGeneration,
  readAuthSession,
  readStoredAuthSession,
  type AuthUser,
} from './auth-client';
import { useAppNotice } from './use-app-notice';
import { API_BASE_URL } from './workspace/contracts';
import {
  deleteProject,
  ProjectQueryError,
  projectQueryKeys,
  useProjectQuery,
  useProjectsQuery,
  type ProjectSummary,
} from './query/projects';
import { AppLink, appPaths, parseAppRoute, useAppNavigate, type AppRoute } from './routing';
import {
  ContactPage,
  NotFoundPage,
  OperationLogPage,
  PageFrame,
  ProjectCanvasPage,
  SettingsPage,
  WorkspacePage,
} from './pages';
import { AuthenticationPage } from './authentication/AuthenticationPage';
import { RouteLoading } from './startup/RouteFallback';
import { SessionLoading } from './startup/SessionLoading';
import { getCustomApiVisibleForUsers } from './state/workspace-preferences';

let canvasModule: Promise<typeof import('./CanvasApplication')> | undefined;
function loadCanvas() {
  return (canvasModule ??= import('./CanvasApplication').catch((error: unknown) => {
    // 预取失败后，允许进入项目时重新加载。
    canvasModule = undefined;
    throw error;
  }));
}
const WorkspaceApp = lazy(() => loadCanvas().then((module) => ({ default: module.WorkspaceApp })));
const ProjectCreateDialog = lazy(() =>
  loadCanvas().then((module) => ({ default: module.ProjectCreateDialog })),
);
const ManagementPage = lazy(() =>
  import('./management').then((module) => ({ default: module.ManagementPage })),
);
const SettingsPanel = lazy(() =>
  import('./workspace/SettingsPanel').then((module) => ({ default: module.SettingsPanel })),
);
const AssistantPage = lazy(() =>
  import('./pages/AssistantPage').then((module) => ({ default: module.AssistantPage })),
);

/** 登录页可恢复的业务意图，只打开新建表单，不自动提交项目或生成请求。 */
type LoginRequestOptions = { createProject?: boolean };

type RouteShellProps = {
  route: AppRoute;
  authUser: AuthUser | null;
  autoRedirectDisabled?: boolean;
  onRequestLogin: (options?: LoginRequestOptions) => void;
  onLoggedOut: () => void;
};

function cacheCreatedProject(queryClient: QueryClient, project: ProjectSummary) {
  queryClient.setQueryData<ProjectSummary[]>(projectQueryKeys.list(false), (current = []) => [
    project,
    ...current.filter((item) => item.id !== project.id),
  ]);
  queryClient.setQueryData(projectQueryKeys.detail(project.id), project);
}

// 同一会话在首页重挂载时沿用进行中的 POST，避免创建两张空白画布。
const pendingDefaultProjects = new WeakMap<
  QueryClient,
  { generation: number; promise: Promise<ProjectSummary> }
>();

function createDefaultProject(queryClient: QueryClient, generation: number) {
  const pending = pendingDefaultProjects.get(queryClient);
  if (pending?.generation === generation) return pending.promise;

  const promise = apiFetch(
    `${API_BASE_URL}/v1/projects`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '未命名画布' }),
    },
    { expectedAuthGeneration: generation },
  )
    .then(async (response) => {
      if (!response.ok) throw new Error('默认画布创建失败');
      const { project } = (await response.json()) as { project?: ProjectSummary };
      if (!project?.id) throw new Error('默认画布创建失败');
      if (getAuthSessionGeneration() === generation) cacheCreatedProject(queryClient, project);
      return project;
    })
    .finally(() => {
      if (pendingDefaultProjects.get(queryClient)?.promise === promise)
        pendingDefaultProjects.delete(queryClient);
    });
  pendingDefaultProjects.set(queryClient, { generation, promise });
  return promise;
}

function DefaultCanvasEntry({ userId }: { userId: string }) {
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const { data: projects, isFetching, isError, refetch } = useProjectsQuery(false, true);
  const [createFailed, setCreateFailed] = useState(false);

  useEffect(() => {
    if (isFetching || isError || !projects || createFailed) return;
    const generation = getAuthSessionGeneration();
    if (readStoredAuthSession()?.user.id !== userId) return;
    let active = true;
    const openProject = ({ id }: ProjectSummary) => {
      if (
        !active ||
        getAuthSessionGeneration() !== generation ||
        parseAppRoute(window.location).id !== 'home'
      )
        return;
      rememberProject(id);
      navigate(appPaths.project(id), { replace: true, transition: false });
    };

    const available = projects.filter((project) => !project.archivedAt);
    const lastProjectId = readLastProjectId();
    const target = available.find((project) => project.id === lastProjectId) ?? available[0];
    if (target) {
      openProject(target);
    } else {
      void createDefaultProject(queryClient, generation).then(openProject, () => {
        if (active && getAuthSessionGeneration() === generation) setCreateFailed(true);
      });
    }

    return () => {
      active = false;
    };
  }, [createFailed, isError, isFetching, navigate, projects, queryClient, userId]);

  if (isFetching || (!isError && !createFailed)) return <RouteLoading />;

  return (
    <main className="mc-project-route-state">
      <h1 role="alert">{isError ? '项目列表加载失败' : '默认画布创建失败'}</h1>
      <p>你可以重试，或前往工作台管理项目。</p>
      <div>
        <UiButton
          type="button"
          className="button button-primary"
          onClick={() => {
            void refetch();
            setCreateFailed(false);
          }}
        >
          重试
        </UiButton>
        <AppLink to={appPaths.workspace}>前往工作台</AppLink>
      </div>
    </main>
  );
}

/** 渲染独立认证页面、公开页面和受保护项目；创建意图通过受控 URL 接续。 */
function RoutedApplication({ route, authUser, onRequestLogin, onLoggedOut }: RouteShellProps) {
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const isAuthenticated = Boolean(authUser);
  const projectsQuery = useProjectsQuery(false, isAuthenticated);
  const projects = isAuthenticated ? (projectsQuery.data ?? []) : [];
  const lastProjectId = isAuthenticated ? readLastProjectId() : null;
  const agentProjectId =
    route.id === 'agent'
      ? (route.projectId ??
        route.returnProjectId ??
        lastProjectId ??
        projects.find((project) => !project.archivedAt)?.id)
      : undefined;
  const scopedProjectId =
    route.id === 'project'
      ? route.projectId
      : route.id === 'settings'
        ? route.projectId
        : agentProjectId;
  const projectQuery = useProjectQuery(isAuthenticated ? scopedProjectId : undefined);
  const [showProjectCreate, setShowProjectCreate] = useState(false);
  const [projectCreateName, setProjectCreateName] = useState('未命名项目');
  const [projectCreateError, setProjectCreateError] = useState('');
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  /** 表单只对发起或明确续接该操作的用户显示，换号时不回显前一账户的输入。 */
  const [projectCreateOwnerId, setProjectCreateOwnerId] = useState<string | null>(null);
  const setPageNotice = useAppNotice();

  useEffect(() => {
    if (!isAuthenticated) setShowProjectCreate(false);
  }, [isAuthenticated]);

  /** 认证成功后显式将尚未提交的创建意图绑定到当前身份。 */
  const resumeProjectCreate = useCallback(() => {
    setProjectCreateOwnerId(readAuthSession()?.user.id ?? null);
    setIsCreatingProject(false);
    setShowProjectCreate(true);
  }, []);

  useEffect(() => {
    if (route.id !== 'workspace' || !route.createProject || !authUser) return;
    if (projectCreateOwnerId !== authUser.id) setProjectCreateName('未命名项目');
    setProjectCreateError('');
    resumeProjectCreate();
    navigate(appPaths.workspace, { replace: true, transition: false });
  }, [authUser, navigate, projectCreateOwnerId, resumeProjectCreate, route]);

  const openProjectCreate = useCallback(() => {
    setProjectCreateName('未命名项目');
    setProjectCreateError('');
    if (!readAuthSession()) {
      onRequestLogin({ createProject: true });
      return;
    }
    resumeProjectCreate();
  }, [onRequestLogin, resumeProjectCreate]);

  const createWorkspaceProject = useCallback(async () => {
    if (!readAuthSession()) {
      setShowProjectCreate(false);
      onRequestLogin({ createProject: true });
      return;
    }
    const name = projectCreateName.trim();
    if (!name) {
      setProjectCreateError('请输入项目名称');
      return;
    }
    setIsCreatingProject(true);
    setProjectCreateError('');
    const requestingUserId = readAuthSession()?.user.id;
    const requestingPath = window.location.pathname;
    try {
      const response = await apiFetch(`${API_BASE_URL}/v1/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (response.status === 401) {
        if (!readAuthSession() && window.location.pathname === requestingPath)
          onRequestLogin({ createProject: true });
        return;
      }
      const result = (await response.json().catch(() => ({}))) as {
        project?: ProjectSummary;
        error?: string;
      };
      if (readAuthSession()?.user.id !== requestingUserId) return;
      if (!response.ok || !result.project) throw new Error(result.error ?? '项目创建失败');
      cacheCreatedProject(queryClient, result.project);
      rememberProject(result.project.id);
      setShowProjectCreate(false);
      navigate(appPaths.project(result.project.id));
    } catch (error) {
      if (readAuthSession()?.user.id === requestingUserId)
        setProjectCreateError(error instanceof Error ? error.message : '项目创建失败');
    } finally {
      if (!readAuthSession() || readAuthSession()?.user.id === requestingUserId)
        setIsCreatingProject(false);
    }
  }, [navigate, onRequestLogin, projectCreateName, queryClient]);

  const handleDeleteProject = useCallback(
    async (project: ProjectSummary) => {
      if (deletingProjectId) return;
      if (!readAuthSession()) {
        onRequestLogin();
        return;
      }
      const requestingUserId = readAuthSession()?.user.id;
      setDeletingProjectId(project.id);
      try {
        await deleteProject(project.id);
        if (readAuthSession()?.user.id !== requestingUserId) return;
        queryClient.setQueryData<ProjectSummary[]>(projectQueryKeys.list(false), (current = []) =>
          current.filter((item) => item.id !== project.id),
        );
        queryClient.setQueryData<ProjectSummary[]>(projectQueryKeys.list(true), (current = []) =>
          current.filter((item) => item.id !== project.id),
        );
        queryClient.removeQueries({ queryKey: projectQueryKeys.detail(project.id) });
        clearRememberedProject(project.id);
      } catch (error) {
        if (readAuthSession()?.user.id === requestingUserId) {
          setPageNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '项目删除失败',
          });
        }
      } finally {
        if (!readAuthSession() || readAuthSession()?.user.id === requestingUserId) {
          setDeletingProjectId(null);
        }
      }
    },
    [deletingProjectId, onRequestLogin, queryClient, setPageNotice],
  );

  let content;
  if (route.id === 'management') {
    content = (
      <Suspense fallback={<SessionLoading />}>
        <ManagementPage
          returnProjectId={route.returnProjectId}
          routePath={route.pathname}
          authUser={authUser}
          onRequestLogin={() => onRequestLogin()}
        />
      </Suspense>
    );
  } else if (route.id === 'workspace') {
    content = (
      <WorkspacePage
        projects={projects}
        activeProjectId={lastProjectId}
        isLoading={isAuthenticated && projectsQuery.isPending}
        error={
          isAuthenticated && projectsQuery.error instanceof Error
            ? projectsQuery.error.message
            : null
        }
        onRetry={isAuthenticated ? () => void projectsQuery.refetch() : undefined}
        onCreateProject={openProjectCreate}
        onDeleteProject={isAuthenticated ? handleDeleteProject : undefined}
        deletingProjectId={deletingProjectId}
        onRequestLogin={isAuthenticated ? undefined : () => onRequestLogin()}
      />
    );
  } else if (route.id === 'contact') {
    content = <ContactPage />;
  } else if (route.id === 'logs') {
    content = <OperationLogPage route={route} user={authUser} />;
  } else if (
    !isAuthenticated &&
    (route.id === 'project' ||
      route.id === 'settings' ||
      route.id === 'studio' ||
      route.id === 'agent')
  ) {
    content = (
      <PageFrame route={route}>
        <section className="mc-project-route-state">
          <UserCircle size={30} aria-hidden="true" />
          <h1>请先登录</h1>
          <p>
            {route.id === 'studio'
              ? '登录后访问控制台。'
              : route.id === 'project'
                ? '登录后访问此项目。'
                : route.id === 'agent'
                  ? '登录后使用 Agent 对话工作台。'
                  : '登录后访问连接与模型设置。'}
          </p>
          <div>
            <UiButton
              type="button"
              className="button button-primary"
              onClick={() => onRequestLogin()}
            >
              <UserCircle size={16} aria-hidden="true" />
              登录
            </UiButton>
            <AppLink to={appPaths.workspace}>返回工作台</AppLink>
          </div>
        </section>
      </PageFrame>
    );
  } else if (route.id === 'settings') {
    const hasProjectContext = Boolean(route.projectId);
    const settingsError =
      hasProjectContext && projectQuery.error instanceof Error ? projectQuery.error.message : null;
    content = (
      <SettingsPage
        projectId={route.projectId}
        projectName={projectQuery.data?.name}
        isLoading={hasProjectContext && projectQuery.isPending}
        error={settingsError}
        onRetry={() => void projectQuery.refetch()}
      >
        {!settingsError && (!hasProjectContext || projectQuery.data) ? (
          <Suspense fallback={<SessionLoading />}>
            <SettingsPanel
              presentation="page"
              projectId={route.projectId ?? null}
              projectName={projectQuery.data?.name ?? '平台全局'}
              onClose={() => navigate(appPaths.workspace)}
              onNotice={setPageNotice}
              isAdmin={authUser?.role === 'admin' || getCustomApiVisibleForUsers()}
            />
          </Suspense>
        ) : null}
      </SettingsPage>
    );
  } else if (route.id === 'agent') {
    const projectStatus = !agentProjectId
      ? projectsQuery.isPending
        ? 'loading'
        : 'not-found'
      : projectQuery.isPending
        ? 'loading'
        : projectQuery.error
          ? projectQuery.error instanceof ProjectQueryError && projectQuery.error.status === 404
            ? 'not-found'
            : 'error'
          : 'ready';
    content = (
      <Suspense fallback={<SessionLoading />}>
        <AssistantPage
          route={route}
          accountId={authUser!.id}
          projectId={agentProjectId ?? null}
          projectName={projectQuery.data?.name}
          status={projectStatus}
          error={projectQuery.error instanceof Error ? projectQuery.error.message : null}
          onRetry={() => {
            if (agentProjectId) void projectQuery.refetch();
            else void projectsQuery.refetch();
          }}
        />
      </Suspense>
    );
  } else if (route.id === 'project') {
    const projectStatus = projectQuery.isPending
      ? 'loading'
      : projectQuery.error
        ? projectQuery.error instanceof ProjectQueryError && projectQuery.error.status === 404
          ? 'not-found'
          : 'error'
        : 'ready';
    content = (
      <ProjectCanvasPage
        projectId={route.projectId}
        status={projectStatus}
        error={projectQuery.error instanceof Error ? projectQuery.error.message : null}
        onRetry={() => void projectQuery.refetch()}
      >
        {projectQuery.data ? (
          <WorkspaceApp
            key={`${authUser?.id ?? 'anonymous'}:${route.projectId}`}
            route={route}
            initialProject={projectQuery.data}
            authUser={authUser}
            onRequestLogin={() => onRequestLogin()}
            onLoggedOut={onLoggedOut}
            onNavigate={(to) => {
              if (readAuthSession()?.user.id === authUser?.id) navigate(to);
            }}
          />
        ) : null}
      </ProjectCanvasPage>
    );
  } else {
    content = <NotFoundPage pathname={route.pathname} />;
  }

  return (
    <>
      {content}
      {isAuthenticated && projectCreateOwnerId === authUser?.id && showProjectCreate && (
        <Suspense fallback={null}>
          <ProjectCreateDialog
            open
            name={projectCreateName}
            error={projectCreateError}
            busy={isCreatingProject}
            onNameChange={(value) => {
              setProjectCreateName(value);
              setProjectCreateError('');
            }}
            onClose={() => setShowProjectCreate(false)}
            onSubmit={() => void createWorkspaceProject()}
          />
        </Suspense>
      )}
    </>
  );
}

export function AppRouteShell(props: RouteShellProps) {
  const { route, authUser, autoRedirectDisabled } = props;
  useEffect(() => {
    // 登录恢复后与项目查询并行下载，模块加载失败仍由实际挂载时的路由边界处理。
    if (authUser && (route.id === 'project' || route.id === 'home')) {
      void loadCanvas().catch(() => {});
    }
  }, [authUser, route.id]);
  if (route.id === 'authentication')
    return <AuthenticationPage authUser={authUser} autoRedirectDisabled={autoRedirectDisabled} />;
  if (route.id === 'home') {
    return authUser ? (
      <DefaultCanvasEntry key={authUser.id} userId={authUser.id} />
    ) : (
      <AuthenticationPage authUser={null} autoRedirectDisabled={autoRedirectDisabled} />
    );
  }
  return <RoutedApplication {...props} />;
}
