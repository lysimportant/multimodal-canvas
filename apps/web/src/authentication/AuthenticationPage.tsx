import { Alert } from 'antd';
import { Button } from '@multimodal-canvas/ui';
import { ArrowLeft, ArrowRight, LoaderCircle, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { AuthUser } from '../auth-client';
import { startNewApiLogin } from '../auth-client';
import { AppLink, appPaths, navigateApp } from '../routing';
import {
  consumeExplicitLogoutAutoRedirectPause,
  readAuthReturnPath,
} from '../routing/auth-navigation';
import { API_BASE_URL, PUBLIC_API_CATALOG_URL } from '../workspace/contracts';
import './authentication.css';

/** New API 唯一登录页所需的当前会话与自动跳转控制。 */
export type AuthenticationPageProps = {
  authUser: AuthUser | null;
  autoRedirectDisabled?: boolean;
};

/** 渲染唯一的 New API 登录入口；无错误且非主动退出时自动跳转并保留安全的站内返回目标。 */
export function AuthenticationPage({
  authUser,
  autoRedirectDisabled = false,
}: AuthenticationPageProps) {
  const atHome = window.location.pathname === appPaths.home;
  const next = readAuthReturnPath();
  const searchParams = new URLSearchParams(window.location.search);
  const failure = searchParams.get('error');
  const [pausedAfterLogout] = useState(
    () => searchParams.get('logged_out') === '1' || consumeExplicitLogoutAutoRedirectPause(),
  );
  const shouldAutoRedirect = !authUser && !failure && !pausedAfterLogout && !autoRedirectDisabled;
  const [leaving, setLeaving] = useState(shouldAutoRedirect);
  const autoStartedRef = useRef(false);

  useEffect(() => {
    if (!shouldAutoRedirect || autoStartedRef.current) return;
    autoStartedRef.current = true;
    setLeaving(true);
    startNewApiLogin(API_BASE_URL, next);
  }, [next, shouldAutoRedirect]);

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  return (
    <div className={`auth-entry-page${leaving ? ' is-leaving' : ''}`}>
      <header className="auth-entry-header">
        <AppLink to={appPaths.home} className="auth-entry-brand" aria-label="LoveTV 主页">
          <img
            className="auth-entry-brand-mark"
            src="/brand/lovetv-icon-48.png"
            alt=""
            width={34}
            height={34}
            aria-hidden="true"
          />
          <strong>LoveTV</strong>
        </AppLink>
      </header>
      <main className="auth-entry-main">
        <section className="auth-entry-content" aria-labelledby="auth-entry-title">
          {!atHome && (
            <Button
              type="button"
              className="auth-entry-back"
              aria-label="返回上一级"
              title="返回上一级"
              onClick={() => {
                if (window.history.length > 1) window.history.back();
                else navigateApp(appPaths.home);
              }}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </Button>
          )}
          <header className="auth-entry-heading">
            <span className="auth-entry-emblem">
              <ShieldCheck size={24} aria-hidden="true" />
            </span>
            <h1 id="auth-entry-title">使用 New API 登录</h1>
          </header>
          <p className="auth-entry-description">
            使用 New API 账号登录后，LoveTV 会同步已授权的分组与模型到画布。
          </p>
          {failure && (
            <Alert
              type="error"
              showIcon
              title={
                failure === 'login_cancelled'
                  ? '已取消登录，你可以随时重新登录。'
                  : '登录未完成，请重试或检查 New API 账号状态。'
              }
            />
          )}
          {authUser ? (
            <Button
              type="button"
              className="mg-button is-primary"
              onClick={() => navigateApp(next, { replace: true, transition: false })}
            >
              <ArrowRight size={17} />
              继续进入画布
            </Button>
          ) : (
            <Button
              type="button"
              className="mg-button is-primary"
              disabled={leaving}
              onClick={() => {
                if (leaving) return;
                setLeaving(true);
                startNewApiLogin(
                  API_BASE_URL,
                  next,
                  pausedAfterLogout ? 'select_account' : undefined,
                );
              }}
            >
              {leaving ? <LoaderCircle size={17} className="mg-spin" /> : <ArrowRight size={17} />}
              {leaving ? '正在前往 New API' : '使用 New API 登录'}
            </Button>
          )}
          <div className="auth-entry-form-ad">
            <a
              className="auth-api-ad"
              href={PUBLIC_API_CATALOG_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              打开 New API
            </a>
          </div>
          <footer className="auth-entry-footer">
            <span>账号权限和费用由 New API 统一管理。</span>
          </footer>
        </section>
      </main>
    </div>
  );
}
