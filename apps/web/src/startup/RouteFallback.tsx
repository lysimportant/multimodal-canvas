import { AlertTriangle, Home, Loader2, RefreshCw } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';

import './RouteFallback.css';

const CHUNK_RELOAD_STORAGE_PREFIX = 'mc:chunk-reload:';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_LOAD_ERROR_PATTERN =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i;

/** 判断异常是否属于前端分包加载失败或发版后旧资源失效。 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name =
    typeof error === 'object' && 'name' in error && typeof error.name === 'string'
      ? error.name
      : '';
  const message =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : '';
  return name === 'ChunkLoadError' || CHUNK_LOAD_ERROR_PATTERN.test(message);
}

function tryClaimChunkReload(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const key = `${CHUNK_RELOAD_STORAGE_PREFIX}${window.location.pathname || '/'}`;
    const lastAttempt = Number(window.sessionStorage.getItem(key) ?? '0');
    const now = Date.now();
    if (
      Number.isFinite(lastAttempt) &&
      lastAttempt > 0 &&
      now - lastAttempt < CHUNK_RELOAD_COOLDOWN_MS
    ) {
      return false;
    }
    window.sessionStorage.setItem(key, String(now));
    return true;
  } catch {
    return false;
  }
}

/** 懒加载路由过渡态。 */
export function RouteLoading() {
  return (
    <main className="route-loading" role="status" aria-live="polite">
      <div className="route-loading-inner">
        <Loader2 size={16} className="route-loading-spinner" aria-hidden="true" />
        <span>正在打开页面…</span>
      </div>
    </main>
  );
}

export type RouteLoadBoundaryProps = {
  children: ReactNode;
  autoReloadOnChunkError?: boolean;
  onReload?: () => void;
};

type RouteLoadBoundaryState = {
  hasError: boolean;
  isChunkError: boolean;
  autoReloading: boolean;
  brandIconFailed: boolean;
};

/** 路由级异常兜底：统一品牌视觉，并在发版导致分包失效时执行一次受控自动刷新。 */
export class RouteLoadBoundary extends Component<RouteLoadBoundaryProps, RouteLoadBoundaryState> {
  state: RouteLoadBoundaryState = {
    hasError: false,
    isChunkError: false,
    autoReloading: false,
    brandIconFailed: false,
  };

  static getDerivedStateFromError(error: Error): Partial<RouteLoadBoundaryState> {
    return { hasError: true, isChunkError: isChunkLoadError(error) };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    if (this.props.autoReloadOnChunkError === false || !isChunkLoadError(error)) return;
    if (!tryClaimChunkReload()) return;
    this.setState({ autoReloading: true });
    this.handleReload();
  }

  private handleReload = () => {
    try {
      if (this.props.onReload) {
        this.props.onReload();
        return;
      }
      window.location.reload();
    } catch {
      // 保留手动重试按钮，避免刷新异常导致二次崩溃。
    }
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const { isChunkError, autoReloading, brandIconFailed } = this.state;

    return (
      <main className="route-load-error" role="alert">
        <section className="route-load-card" aria-labelledby="route-load-error-title">
          <div className="route-load-brand-badge">
            {brandIconFailed ? (
              <AlertTriangle size={34} className="route-load-fallback-icon" aria-hidden="true" />
            ) : (
              <img
                src="/brand/lovetv-icon-192.png"
                alt=""
                className="route-load-brand-icon"
                onError={() => this.setState({ brandIconFailed: true })}
              />
            )}
            <span className="route-load-status-dot" aria-hidden="true">
              <AlertTriangle size={12} />
            </span>
          </div>

          <span className="route-load-pill">LoveTV · 页面恢复</span>

          <div className="route-load-copy">
            <h1 id="route-load-error-title">
              {isChunkError ? '页面版本已更新' : '页面暂时无法打开'}
            </h1>
            <p>
              {isChunkError
                ? autoReloading
                  ? '检测到站点已发布新版本，正在为您自动刷新…'
                  : '站点刚刚更新或网络短暂波动，旧版页面资源已失效，重新加载即可恢复正常。'
                : '页面代码加载或渲染出现异常，请重试或返回首页继续使用。'}
            </p>
          </div>

          <div className="route-load-actions">
            <button type="button" className="route-load-btn is-primary" onClick={this.handleReload}>
              <RefreshCw size={15} aria-hidden="true" />
              <span>重新加载</span>
            </button>
            <a href="/" className="route-load-btn is-secondary">
              <Home size={15} aria-hidden="true" />
              <span>返回首页</span>
            </a>
          </div>

          <p className="route-load-hint">
            若重新加载后仍无法打开，可尝试强制刷新（Ctrl + Shift + R）或稍后再试。
          </p>
        </section>
      </main>
    );
  }
}
