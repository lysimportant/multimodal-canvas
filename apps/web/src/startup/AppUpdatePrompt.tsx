import { RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { isChunkLoadError } from './RouteFallback';
import './AppUpdatePrompt.css';

const DISMISSED_BUILD_STORAGE_KEY = 'mc:dismissed-build-id';
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MIN_CHECK_INTERVAL_MS = 10_000;

function readDismissedBuildId(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISSED_BUILD_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedBuildId(buildId: string): void {
  try {
    window.sessionStorage.setItem(DISMISSED_BUILD_STORAGE_KEY, buildId);
  } catch {
    // 忽略隐私模式或存储受限错误。
  }
}

export type AppUpdatePromptProps = {
  currentBuildId?: string;
  pollIntervalMs?: number;
  minCheckIntervalMs?: number;
  onReload?: () => void;
};

/** 轻量发版更新提示：常规更新右下角非阻塞提醒；分包加载失败（chunk 404）升级为居中强提示。 */
export function AppUpdatePrompt({
  currentBuildId = typeof __APP_BUILD_ID__ === 'string' ? __APP_BUILD_ID__ : 'dev',
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  minCheckIntervalMs = DEFAULT_MIN_CHECK_INTERVAL_MS,
  onReload,
}: AppUpdatePromptProps) {
  const titleId = useId();
  const descId = useId();
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;

  const [availableVersion, setAvailableVersion] = useState<string | null>(null);
  const [urgent, setUrgent] = useState(false);

  useEffect(() => {
    if (!currentBuildId || currentBuildId === 'dev') return;

    let active = true;
    let inFlight = false;
    let lastCheckedAt = -Infinity;

    const checkVersion = async () => {
      if (!active || inFlight) return;
      if (document.visibilityState === 'hidden' || !navigator.onLine) return;
      const now = Date.now();
      if (now - lastCheckedAt < minCheckIntervalMs) return;
      lastCheckedAt = now;
      inFlight = true;
      try {
        const res = await fetch(`/version.json?t=${now}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { buildId?: unknown };
        const remoteBuildId = typeof data?.buildId === 'string' ? data.buildId.trim() : '';
        if (!active || !remoteBuildId || remoteBuildId === currentBuildId) return;
        if (readDismissedBuildId() === remoteBuildId) return;
        setAvailableVersion(remoteBuildId);
      } catch {
        // 静默忽略版本检测失败，不干扰正常创作流程。
      } finally {
        inFlight = false;
      }
    };

    const triggerUrgent = () => {
      if (!active) return;
      setUrgent(true);
      setAvailableVersion((prev) => prev ?? 'chunk-outdated');
    };

    const onPreloadError = () => {
      triggerUrgent();
    };

    const onWindowError = (event: ErrorEvent) => {
      if (isChunkLoadError(event.error) || isChunkLoadError(event.message)) {
        triggerUrgent();
      }
    };

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (isChunkLoadError(event.reason)) {
        triggerUrgent();
      }
    };

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void checkVersion();
      }
    };

    const timer = window.setInterval(() => {
      void checkVersion();
    }, pollIntervalMs);

    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    window.addEventListener('focus', onVisibilityOrFocus);
    window.addEventListener('online', onVisibilityOrFocus);
    window.addEventListener('vite:preloadError', onPreloadError);
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);

    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      window.removeEventListener('focus', onVisibilityOrFocus);
      window.removeEventListener('online', onVisibilityOrFocus);
      window.removeEventListener('vite:preloadError', onPreloadError);
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, [currentBuildId, minCheckIntervalMs, pollIntervalMs]);

  const handleDismiss = useCallback(() => {
    if (!urgent && availableVersion) {
      writeDismissedBuildId(availableVersion);
    }
    setUrgent(false);
    setAvailableVersion(null);
  }, [availableVersion, urgent]);

  const handleRefresh = useCallback(() => {
    window.dispatchEvent(new CustomEvent('canvas:before-reload'));
    if (onReloadRef.current) {
      onReloadRef.current();
      return;
    }
    window.location.reload();
  }, []);

  if (!availableVersion && !urgent) return null;

  if (urgent) {
    return (
      <div className="mc-update-backdrop">
        <div
          className="mc-update-card is-urgent"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descId}
        >
          <div className="mc-update-head">
            <div className="mc-update-title">
              <RefreshCw size={16} className="mc-update-icon" aria-hidden="true" />
              <h2 id={titleId}>页面资源已更新</h2>
            </div>
          </div>
          <p id={descId} className="mc-update-desc">
            站点刚完成更新，当前页面资源已失效，请刷新页面以继续使用。
          </p>
          <div className="mc-update-actions">
            <button type="button" className="mc-update-btn is-secondary" onClick={handleDismiss}>
              关闭
            </button>
            <button type="button" className="mc-update-btn is-primary" onClick={handleRefresh}>
              <RefreshCw size={14} aria-hidden="true" />
              <span>立即刷新</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="mc-update-card is-toast"
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={descId}
    >
      <div className="mc-update-head">
        <div className="mc-update-title">
          <RefreshCw size={16} className="mc-update-icon" aria-hidden="true" />
          <h2 id={titleId}>发现新版本</h2>
        </div>
        <button
          type="button"
          className="mc-update-close"
          aria-label="稍后再说"
          onClick={handleDismiss}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <p id={descId} className="mc-update-desc">
        系统已更新，刷新页面后即可使用最新版本。
      </p>
      <div className="mc-update-actions">
        <button type="button" className="mc-update-btn is-secondary" onClick={handleDismiss}>
          稍后再说
        </button>
        <button type="button" className="mc-update-btn is-primary" onClick={handleRefresh}>
          <RefreshCw size={14} aria-hidden="true" />
          <span>立即刷新</span>
        </button>
      </div>
    </div>
  );
}
