import type { MouseEvent, ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';

import { AppNavigation } from '../navigation';
import type { AppRoute } from '../routing';
import {
  AppLink,
  appPaths,
  parseAppRoute,
  readReturnProjectId,
  ProjectReturnProvider,
} from '../routing';

import './page-frame.css';

const inAppBackPaths = new Map<string, string>();

function locationHref() {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function resolvePreviousPageHref() {
  const currentHref = locationHref();
  const trackedHref = inAppBackPaths.get(currentHref);
  if (trackedHref) return trackedHref;

  if (!document.referrer) return undefined;
  try {
    const referrer = new URL(document.referrer);
    if (referrer.origin !== window.location.origin) return undefined;

    const referrerHref = `${referrer.pathname}${referrer.search}${referrer.hash}`;
    if (referrerHref === currentHref || parseAppRoute(referrerHref).id === 'not-found') {
      return undefined;
    }
    return referrerHref;
  } catch {
    return undefined;
  }
}

function rememberInAppNavigation(event: MouseEvent<HTMLDivElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }

  const target = event.target;
  if (!(target instanceof Element)) return;
  const link = target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement)) return;
  if ((link.target && link.target !== '_self') || link.hasAttribute('download')) return;

  let destination: URL;
  try {
    destination = new URL(link.href, window.location.href);
  } catch {
    return;
  }
  if (destination.origin !== window.location.origin) return;

  const destinationHref = `${destination.pathname}${destination.search}${destination.hash}`;
  const sourceHref = locationHref();
  const source = new URL(sourceHref, window.location.origin);
  if (
    parseAppRoute(destinationHref).id === 'not-found' ||
    (destination.pathname === source.pathname && destination.search === source.search)
  ) {
    return;
  }

  inAppBackPaths.set(destinationHref, sourceHref);
  queueMicrotask(() => {
    if (locationHref() !== destinationHref && inAppBackPaths.get(destinationHref) === sourceHref) {
      inAppBackPaths.delete(destinationHref);
    }
  });
}

export type PageFrameProps = {
  route: AppRoute;
  projectId?: string | null;
  /** 来源项目名称未知时，返回入口使用通用文案。 */
  projectName?: string | null;
  navigationActions?: ReactNode;
  mainClassName?: string;
  children: ReactNode;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

export function PageFrame({
  route,
  projectId,
  projectName,
  navigationActions,
  mainClassName = '',
  children,
  onNavigate,
}: PageFrameProps) {
  const returnProjectId =
    projectId ?? route.returnProjectId ?? readReturnProjectId(window.location.search);
  const previousPageHref = returnProjectId ? undefined : resolvePreviousPageHref();
  const backHref = returnProjectId
    ? appPaths.project(returnProjectId)
    : (previousPageHref ?? appPaths.workspace);
  const backLabel = returnProjectId
    ? projectName
      ? `返回项目：${projectName}`
      : '返回项目'
    : previousPageHref
      ? '返回上一页'
      : '返回工作台';

  return (
    <ProjectReturnProvider projectId={returnProjectId}>
      <div
        className={`mc-page-shell has-page-back${returnProjectId ? ' has-return-project' : ''}`}
        onClickCapture={rememberInAppNavigation}
      >
        <a className="mc-skip-link" href="#mc-page-main">
          跳到主要内容
        </a>
        <AppNavigation
          route={route}
          projectId={returnProjectId}
          actions={navigationActions}
          onNavigate={onNavigate}
        />
        <main id="mc-page-main" className={`mc-page-main ${mainClassName}`.trim()}>
          {children}
        </main>
        <AppLink
          aria-label={backLabel}
          className="mc-return-project"
          to={backHref}
          title={backLabel}
        >
          <ArrowLeft size={16} aria-hidden="true" />
          <span>{backLabel}</span>
        </AppLink>
      </div>
    </ProjectReturnProvider>
  );
}
