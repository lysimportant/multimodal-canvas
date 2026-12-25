import type { CanvasDocument } from '@multimodal-canvas/domain';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { apiFetch, readAuthSession } from './auth-client';
import { useAccountActions } from './navigation/AccountMenu';
import { HomePage } from './pages/HomePage';
import { useHomeImageStudio } from './pages/use-home-image-studio';
import {
  deleteProject,
  projectQueryKeys,
  useProjectsQuery,
  type ProjectSummary,
} from './query/projects';
import { appPaths, useAppNavigate, type AppRoute } from './routing';
import { clearRememberedProject, readLastProjectId, rememberProject } from './state/last-project';
import { API_BASE_URL } from './workspace/contracts';

/** 控制台创建画布请求参数，包含项目名称和可选的初始文档。 */
export type HomeCreateCanvasRequest = {
  name: string;
  initialCanvas?: CanvasDocument;
};

/** 控制台容器，提供最近项目、创作工作台和画布创建入口。 */
export function HomeApplication({
  route,
  embeddedShortcuts,
}: {
  route: Extract<AppRoute, { id: 'studio' }>;
  embeddedShortcuts: boolean;
}) {
  const accountActions = useAccountActions();
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const user = accountActions?.user ?? null;
  const projectsQuery = useProjectsQuery(false, Boolean(user));
  const projects = user ? (projectsQuery.data ?? []) : [];
  const lastProjectId = user ? readLastProjectId() : null;
  const continueProject: ProjectSummary | null =
    projects.find((project) => project.id === lastProjectId) ?? projects[0] ?? null;

  const [creatingCanvas, setCreatingCanvas] = useState(false);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [galleryRefreshKey, setGalleryRefreshKey] = useState(0);

  const imageStudio = useHomeImageStudio({
    userId: user?.id,
    onRequestLogin: () => accountActions?.onRequestLogin(),
    onRefreshCredits: () => accountActions?.onRefreshCredits?.(),
    onGenerationSucceeded: () => setGalleryRefreshKey((current) => current + 1),
  });

  const handleCreateCanvas = useCallback(
    async ({ name, initialCanvas }: HomeCreateCanvasRequest) => {
      if (creatingCanvas) return;
      if (!readAuthSession()) {
        accountActions?.onRequestLogin();
        return;
      }

      const trimmedName = name.trim().slice(0, 120) || '未命名画布';
      const requestingUserId = readAuthSession()?.user.id;
      setCreatingCanvas(true);
      setCreateError(null);

      try {
        const createResponse = await apiFetch(`${API_BASE_URL}/v1/projects`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: trimmedName }),
        });
        if (createResponse.status === 401) {
          accountActions?.onRequestLogin();
          return;
        }
        const createResult = (await createResponse.json().catch(() => ({}))) as {
          project?: ProjectSummary;
          error?: string;
        };
        if (readAuthSession()?.user.id !== requestingUserId) return;
        if (!createResponse.ok || !createResult.project) {
          throw new Error(createResult.error ?? '项目创建失败，请稍后重试');
        }

        const project = createResult.project;

        // 若携带初始模板/草稿画布，尝试以 revision=0 原子写入；失败时仍允许进入刚建好的空画布。
        if (initialCanvas && initialCanvas.nodes.length > 0) {
          try {
            await apiFetch(`${API_BASE_URL}/v1/projects/${encodeURIComponent(project.id)}/canvas`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...initialCanvas, revision: 0 }),
            });
          } catch {
            // 保留已创建的项目，避免因网络抖动重复建项目。
          }
        }

        if (readAuthSession()?.user.id !== requestingUserId) return;
        queryClient.setQueryData<ProjectSummary[]>(projectQueryKeys.list(false), (current = []) => [
          project,
          ...current.filter((item) => item.id !== project.id),
        ]);
        queryClient.setQueryData(projectQueryKeys.detail(project.id), project);
        rememberProject(project.id);
        navigate(appPaths.project(project.id));
      } catch (error) {
        if (readAuthSession()?.user.id === requestingUserId) {
          setCreateError(error instanceof Error ? error.message : '项目创建失败，请稍后重试');
        }
      } finally {
        if (!readAuthSession() || readAuthSession()?.user.id === requestingUserId) {
          setCreatingCanvas(false);
        }
      }
    },
    [accountActions, creatingCanvas, navigate, queryClient],
  );

  const handleDeleteProject = useCallback(
    async (project: { id: string; name: string }) => {
      if (deletingProjectId) return;
      if (!readAuthSession()) {
        accountActions?.onRequestLogin();
        return;
      }
      const requestingUserId = readAuthSession()?.user.id;
      setDeletingProjectId(project.id);
      setCreateError(null);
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
          setCreateError(error instanceof Error ? error.message : '项目删除失败，请稍后重试');
        }
      } finally {
        if (!readAuthSession() || readAuthSession()?.user.id === requestingUserId) {
          setDeletingProjectId(null);
        }
      }
    },
    [accountActions, deletingProjectId, queryClient],
  );

  return (
    <HomePage
      studioView={route.view}
      embedded={route.embedded}
      embeddedShortcuts={embeddedShortcuts}
      continueProject={continueProject}
      projects={projects}
      onCreateCanvas={handleCreateCanvas}
      onDeleteProject={handleDeleteProject}
      deletingProjectId={deletingProjectId}
      creatingCanvas={creatingCanvas}
      createError={createError}
      onClearCreateError={() => setCreateError(null)}
      imageStudio={imageStudio}
      galleryRefreshKey={galleryRefreshKey}
    />
  );
}
