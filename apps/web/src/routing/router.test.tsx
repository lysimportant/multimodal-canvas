import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ContactPage } from '../pages/ContactPage';
import {
  AppLink,
  AppRouter,
  ProjectReturnProvider,
  navigateApp,
  shouldInterceptAppLink,
} from './router';
import { appPaths, getNavigationSection, parseAppRoute } from './routes';
import { buildAuthPagePath, readAuthReturnPath } from './auth-navigation';

describe('application route contracts', () => {
  it('独立合并返回来源，保留筛选、创建意图和片段，并兼容旧链接', () => {
    expect(appPaths.withProject('/resources?projectId=filter&tag=a#preview', 'origin')).toBe(
      '/resources?projectId=filter&tag=a&returnProjectId=origin#preview',
    );
    expect(appPaths.withProject('/workspace?create=1', 'origin')).toBe(
      '/workspace?create=1&returnProjectId=origin',
    );
    expect(parseAppRoute('/resources?projectId=filter&returnProjectId=origin')).toMatchObject({
      returnProjectId: 'origin',
    });
    expect(parseAppRoute('/resources?projectId=legacy')).toMatchObject({
      returnProjectId: 'legacy',
    });
    expect(appPaths.withProject('https://example.test/resource', 'origin')).toBe(
      'https://example.test/resource',
    );
    expect(appPaths.withProject('/projects/target', 'origin')).toBe('/projects/target');
    expect(appPaths.withProject(appPaths.home, 'origin')).toBe('/');
    expect(appPaths.withProject(appPaths.studio, 'origin')).toBe('/studio');
  });
  it('parses every supported route and settings project context', () => {
    expect(parseAppRoute('/')).toEqual({ id: 'home', pathname: '/' });
    expect(parseAppRoute('/studio/')).toEqual({ id: 'studio', pathname: '/studio' });
    expect(parseAppRoute('/workspace/')).toEqual({ id: 'workspace', pathname: '/workspace' });
    expect(parseAppRoute('/agent?project=project%201')).toMatchObject({
      id: 'agent',
      pathname: '/agent',
      projectId: 'project 1',
      returnProjectId: 'project 1',
    });
    expect(getNavigationSection(parseAppRoute('/agent'))).toBe('agent');
    expect(parseAppRoute('/contact/')).toEqual({ id: 'contact', pathname: '/contact' });
    expect(parseAppRoute('/logs')).toEqual({ id: 'logs', pathname: '/logs' });
    expect(getNavigationSection(parseAppRoute('/logs'))).toBeNull();
    expect(parseAppRoute('/share#token=example')).toEqual({ id: 'share', pathname: '/share' });
    expect(getNavigationSection(parseAppRoute('/share'))).toBeNull();
    expect(parseAppRoute('/settings?project=project%201')).toEqual({
      id: 'settings',
      pathname: '/settings',
      projectId: 'project 1',
      returnProjectId: 'project 1',
    });
    expect(parseAppRoute('/projects/project%201')).toEqual({
      id: 'project',
      pathname: '/projects/project%201',
      projectId: 'project 1',
    });
    expect(parseAppRoute('/missing')).toEqual({ id: 'not-found', pathname: '/missing' });
    expect(parseAppRoute('/projects/%2F')).toEqual({
      id: 'not-found',
      pathname: '/projects/%2F',
    });
  });

  it('builds encoded paths and highlights project canvases as workspace content', () => {
    expect(appPaths.project('project / 1')).toBe('/projects/project%20%2F%201');
    expect(appPaths.settings('project 1')).toBe('/settings?project=project+1');
    expect(appPaths.contact).toBe('/contact');
    expect(appPaths.studio).toBe('/studio');
    expect(getNavigationSection(parseAppRoute('/studio'))).toBe('studio');
    expect(getNavigationSection(parseAppRoute('/'))).toBeNull();
    expect(getNavigationSection(parseAppRoute('/projects/project-1'))).toBe('workspace');
    expect(getNavigationSection(parseAppRoute('/contact'))).toBeNull();
    expect(getNavigationSection(parseAppRoute('/not-found'))).toBeNull();
  });

  it('解析图片和视频工作台直达参数，其他入口保留默认行为', () => {
    expect(parseAppRoute('/studio?view=image&embed=1')).toEqual({
      id: 'studio',
      pathname: '/studio',
      view: 'image',
      embedded: true,
    });
    expect(parseAppRoute('/studio?view=video&embed=0')).toEqual({
      id: 'studio',
      pathname: '/studio',
      view: 'video',
    });
    expect(parseAppRoute('/studio?view=unknown&embed=1')).toEqual({
      id: 'studio',
      pathname: '/studio',
    });
    expect(parseAppRoute('/studio?embed=1')).toEqual({ id: 'studio', pathname: '/studio' });
    expect(parseAppRoute('/workspace?view=image&embed=1&create=1')).toEqual({
      id: 'workspace',
      pathname: '/workspace',
      createProject: true,
    });
  });

  it('旧认证地址均收口到 New API 登录，并显式解析仅打开表单的创建意图', () => {
    for (const page of ['login', 'register', 'verify', 'forgot-password'] as const) {
      expect(parseAppRoute(`/auth/${page}`)).toEqual({
        id: 'authentication',
        pathname: `/auth/${page}`,
      });
      expect(getNavigationSection(parseAppRoute(`/auth/${page}`))).toBeNull();
    }
    expect(parseAppRoute('/workspace?create=1')).toEqual({
      id: 'workspace',
      pathname: '/workspace',
      createProject: true,
    });
    expect(parseAppRoute('/auth/missing').id).toBe('not-found');
  });

  it('保留合法站内登录返回地址，拒绝外链和认证页循环', () => {
    const loginPath = buildAuthPagePath('/workspace?create=1');
    expect(readAuthReturnPath(new URL(loginPath, 'http://localhost').search)).toBe(
      '/workspace?create=1',
    );
    expect(buildAuthPagePath()).toBe('/auth/login');
    expect(buildAuthPagePath('/')).toBe('/auth/login');
    expect(readAuthReturnPath('')).toBe('/');
    for (const target of [
      '/studio',
      '/workspace',
      '/agent?project=example',
      '/projects/example',
      '/settings',
      '/admin',
    ]) {
      const explicitLogin = buildAuthPagePath(target);
      expect(readAuthReturnPath(new URL(explicitLogin, 'http://localhost').search)).toBe(target);
    }
    for (const target of [
      'https://example.com',
      '//example.com',
      '/\\example.com',
      '/missing',
      '/auth/login',
      '/auth/register',
      '/auth/forgot-password',
      '/auth/verify?purpose=register',
    ]) {
      expect(readAuthReturnPath(`?${new URLSearchParams({ next: target })}`)).toBe('/');
    }
    const emailVerification = '/auth/verify?purpose=email&email=new%40example.test';
    expect(readAuthReturnPath(`?${new URLSearchParams({ next: emailVerification })}`)).toBe('/');
    expect(readAuthReturnPath('?next=%2Fprojects%2Fexample')).toBe('/projects/example');
    expect(
      readAuthReturnPath(
        `?${new URLSearchParams({ next: '/workspace?create=1&password=secret&code=123456#private' })}`,
      ),
    ).toBe('/workspace?create=1');
  });

  it('登录返回只保留受支持的工作台视图和嵌入参数', () => {
    const loginPath = buildAuthPagePath('/studio?view=video&embed=1&unrelated=1#ignored');
    expect(readAuthReturnPath(new URL(loginPath, 'http://localhost').search)).toBe(
      '/studio?view=video&embed=1',
    );
    expect(readAuthReturnPath('?next=%2Fstudio%3Fview%3Dimage%26embed%3Dtrue')).toBe(
      '/studio?view=image',
    );
    expect(readAuthReturnPath('?next=%2Fstudio%3Fview%3Dunknown%26embed%3D1')).toBe('/studio');
  });
});

describe('contact page route target', () => {
  afterEach(() => cleanup());

  it('renders product capabilities and the configured contact channel', () => {
    render(<ContactPage />);

    expect(screen.getByRole('heading', { level: 1, name: '联系我们' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'API 模型与多模态画布' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '提示词 Skill 与参考资料' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '短视频复刻与素材版本' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '产品咨询与问题反馈' })).toBeVisible();
    expect(screen.getByRole('link', { name: /lysimportant@Outlook.com/i })).toHaveAttribute(
      'href',
      'mailto:lysimportant@Outlook.com',
    );
  });
});

describe('History API router', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => cleanup());

  it('管理子链接继承来源，返回项目使用精确目标地址', () => {
    render(
      <ProjectReturnProvider projectId="origin">
        <AppLink to="/resources?projectId=filter">资源</AppLink>
        <AppLink to="/projects/origin">返回项目</AppLink>
      </ProjectReturnProvider>,
    );
    expect(screen.getByRole('link', { name: '资源' })).toHaveAttribute(
      'href',
      '/resources?projectId=filter&returnProjectId=origin',
    );
    expect(screen.getByRole('link', { name: '返回项目' })).toHaveAttribute(
      'href',
      '/projects/origin',
    );
    fireEvent.click(screen.getByRole('link', { name: '资源' }));
    expect(window.location.search).toBe('?projectId=filter&returnProjectId=origin');
  });

  it('updates after application navigation and browser back/forward', async () => {
    render(
      <AppRouter>
        {(route) => <output aria-label="current-route">{`${route.id}:${route.pathname}`}</output>}
      </AppRouter>,
    );

    expect(screen.getByLabelText('current-route')).toHaveTextContent('home:/');
    act(() => expect(navigateApp('/workspace')).toBe(true));
    expect(screen.getByLabelText('current-route')).toHaveTextContent('workspace:/workspace');
    act(() => expect(navigateApp('/settings')).toBe(true));
    expect(screen.getByLabelText('current-route')).toHaveTextContent('settings:/settings');

    window.history.back();
    await waitFor(() =>
      expect(screen.getByLabelText('current-route')).toHaveTextContent('workspace:/workspace'),
    );
    window.history.forward();
    await waitFor(() =>
      expect(screen.getByLabelText('current-route')).toHaveTextContent('settings:/settings'),
    );
  });

  it('intercepts an unmodified same-origin primary-button link', () => {
    render(<AppLink to="/workspace">普通链接</AppLink>);
    fireEvent.click(screen.getByRole('link', { name: '普通链接' }));
    expect(window.location.pathname).toBe('/workspace');
  });

  it('preserves modifier, middle-button, target, download, and external navigation', () => {
    const primaryClick = {
      button: 0,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(shouldInterceptAppLink(primaryClick, '/workspace', undefined, undefined)).toBe(true);
    expect(
      shouldInterceptAppLink(
        { ...primaryClick, ctrlKey: true },
        '/workspace',
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      shouldInterceptAppLink(
        { ...primaryClick, metaKey: true },
        '/workspace',
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      shouldInterceptAppLink(
        { ...primaryClick, shiftKey: true },
        '/workspace',
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      shouldInterceptAppLink({ ...primaryClick, button: 1 }, '/workspace', undefined, undefined),
    ).toBe(false);
    expect(shouldInterceptAppLink(primaryClick, '/workspace', '_blank', undefined)).toBe(false);
    expect(shouldInterceptAppLink(primaryClick, '/workspace', undefined, 'canvas.json')).toBe(
      false,
    );
    expect(
      shouldInterceptAppLink(primaryClick, 'https://example.com/docs', undefined, undefined),
    ).toBe(false);
  });
});
