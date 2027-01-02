import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppLink, AppRouter } from '../routing';
import { PageFrame } from './PageFrame';

vi.mock('../navigation', () => ({
  AppNavigation: () => null,
}));

const pageFrameCss = readFileSync(
  resolve(process.cwd(), 'src/pages/page-frame.css'),
  'utf8',
).replace(/\s+/g, ' ');

function setReferrer(value: string) {
  Object.defineProperty(document, 'referrer', {
    configurable: true,
    value,
  });
}

describe('PageFrame back link', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/settings?case=default');
    setReferrer('');
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(document, 'referrer');
  });

  it('keeps the explicit project return target and accessible label', () => {
    render(
      <PageFrame
        route={{ id: 'settings', pathname: '/settings', projectId: 'project alpha' }}
        projectId="project alpha"
        projectName="品牌短片"
      >
        页面内容
      </PageFrame>,
    );

    expect(screen.getByRole('link', { name: '返回项目：品牌短片' })).toHaveAttribute(
      'href',
      '/projects/project%20alpha',
    );
  });

  it('uses a recognized same-origin document referrer', () => {
    setReferrer(`${window.location.origin}/workspace?from=previous#projects`);
    render(<PageFrame route={{ id: 'settings', pathname: '/settings' }}>页面内容</PageFrame>);

    expect(screen.getByRole('link', { name: '返回上一页' })).toHaveAttribute(
      'href',
      '/workspace?from=previous#projects',
    );
  });

  it('falls back to the workspace for an external referrer and supports keyboard activation', async () => {
    setReferrer('https://outside.example/workspace');
    const user = userEvent.setup();
    render(<PageFrame route={{ id: 'settings', pathname: '/settings' }}>页面内容</PageFrame>);

    const backLink = screen.getByRole('link', { name: '返回工作台' });
    expect(backLink).toHaveAttribute('href', '/workspace');
    backLink.focus();
    expect(backLink).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(window.location.pathname).toBe('/workspace');
  });

  it('tracks a confirmed in-app link navigation as the previous page', async () => {
    window.history.replaceState(null, '', '/contact?case=from');
    const user = userEvent.setup();

    render(
      <AppRouter>
        {(route) => (
          <PageFrame route={route}>
            <AppLink to="/settings?case=to">打开设置</AppLink>
          </PageFrame>
        )}
      </AppRouter>,
    );

    await user.click(screen.getByRole('link', { name: '打开设置' }));

    expect(window.location.pathname).toBe('/settings');
    expect(screen.getByRole('link', { name: '返回上一页' })).toHaveAttribute(
      'href',
      '/contact?case=from',
    );
  });

  it('reserves space for the fixed back link and constrains it on narrow viewports', () => {
    expect(pageFrameCss).toContain('max-width: min(260px, calc(100vw - 32px))');
    expect(pageFrameCss).toContain(
      '.has-page-back > .mc-page-main { padding-bottom: calc(76px + env(safe-area-inset-bottom, 0px));',
    );
  });
});
