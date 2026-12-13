import { useAccountActions } from './navigation/AccountMenu';
import { useProjectsQuery, type ProjectSummary } from './query/projects';
import { HomePage } from './pages/HomePage';

const PROJECT_STORAGE_KEY = 'multimodal-canvas:project-id';

/** 首页只呈现首页内容和最近项目；会话与账户操作由 AppContent 统一提供。 */
export function HomeApplication() {
  const accountActions = useAccountActions();
  const user = accountActions?.user ?? null;
  const projectsQuery = useProjectsQuery(false, Boolean(user));
  const projects = user ? (projectsQuery.data ?? []) : [];
  const lastProjectId = user ? localStorage.getItem(PROJECT_STORAGE_KEY) : null;
  const continueProject: ProjectSummary | null =
    projects.find((project) => project.id === lastProjectId) ?? projects[0] ?? null;

  return <HomePage continueProject={continueProject} />;
}
