import { useQuery } from '@tanstack/react-query';
import { Alert, Button } from 'antd';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import type { AppRoute } from '../routing';
import { AppLink, appPaths } from '../routing';
import { usePlatformModelCatalogQuery } from '../query/models';
import { fetchSkillLibrary } from '../skill-library';
import { CanvasAssistantPanel } from '../assistant/CanvasAssistantPanel';
import { PageFrame } from './PageFrame';
import './assistant-page.css';

export type AssistantPageProps = {
  route: Extract<AppRoute, { id: 'agent' }>;
  accountId: string;
  projectId: string | null;
  projectName?: string;
  status: 'loading' | 'ready' | 'error' | 'not-found';
  error?: string | null;
  onRetry?: () => void;
};

const EMPTY_NODES: never[] = [];
const EMPTY_ASSETS: never[] = [];

export function AssistantPage({
  route,
  accountId,
  projectId,
  projectName,
  status,
  error,
  onRetry,
}: AssistantPageProps) {
  const modelsQuery = usePlatformModelCatalogQuery(accountId);
  const skillsQuery = useQuery({
    queryKey: ['prompt-skills', accountId],
    enabled: Boolean(projectId && status === 'ready'),
    queryFn: ({ signal }) => fetchSkillLibrary(signal),
    retry: false,
  });

  return (
    <PageFrame
      route={route}
      projectId={projectId}
      projectName={projectName}
      mainClassName="mc-agent-page-main"
    >
      {status === 'loading' ? (
        <section className="mc-agent-page-state" role="status" aria-live="polite">
          <span className="mc-agent-page-spinner" aria-hidden="true" />
          <strong>正在打开 Agent 工作区</strong>
          <span>正在读取项目与对话入口…</span>
        </section>
      ) : status === 'error' ? (
        <Alert
          className="mc-agent-page-alert"
          type="error"
          showIcon
          icon={<AlertTriangle size={20} aria-hidden="true" />}
          title="项目加载失败"
          description={error ?? '请检查项目访问权限后重试。'}
          action={
            onRetry ? (
              <Button icon={<RotateCcw size={14} />} onClick={onRetry}>
                重试
              </Button>
            ) : null
          }
        />
      ) : status === 'not-found' || !projectId ? (
        <section className="mc-agent-page-state">
          <strong>先选择一个画布项目</strong>
          <span>Agent 对话按项目保存，可以从画布工作台进入现有项目。</span>
          <AppLink to={appPaths.workspace}>打开画布工作台</AppLink>
        </section>
      ) : modelsQuery.isPending ? (
        <section className="mc-agent-page-state" role="status" aria-live="polite">
          <span className="mc-agent-page-spinner" aria-hidden="true" />
          <strong>正在加载对话模型</strong>
          <span>模型可用后即可继续项目中的 Agent 对话。</span>
        </section>
      ) : modelsQuery.isError ? (
        <Alert
          className="mc-agent-page-alert"
          type="error"
          showIcon
          icon={<AlertTriangle size={20} aria-hidden="true" />}
          title="模型目录加载失败"
          description={modelsQuery.error.message}
          action={
            <Button icon={<RotateCcw size={14} />} onClick={() => void modelsQuery.refetch()}>
              重试
            </Button>
          }
        />
      ) : (
        <section className="mc-agent-page-stage" aria-label="Agent 多对话工作区">
          {skillsQuery.isError ? (
            <div className="mc-agent-page-skill-error" role="status">
              Skill 库暂时无法读取。可在 Agent 中重试加载。
            </div>
          ) : null}
          <CanvasAssistantPanel
            key={`${accountId}::${projectId}`}
            presentation="page"
            accountId={accountId}
            projectId={projectId}
            canvasRevision={0}
            nodes={EMPTY_NODES}
            selectedNodeIds={[]}
            assets={EMPTY_ASSETS}
            skills={skillsQuery.data ?? []}
            onRequestSkills={() => void skillsQuery.refetch()}
            models={modelsQuery.data ?? []}
            onLocateNode={() => undefined}
          />
        </section>
      )}
    </PageFrame>
  );
}
