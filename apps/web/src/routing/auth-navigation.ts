import { appPaths, parseAppRoute } from './routes';

/** 登录返回地址只接受应用已知的站内页面，禁止外部地址与认证页循环。 */
function safeAuthReturnPath(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value))
    return appPaths.home;
  try {
    const base = 'http://multimodal-canvas.local';
    const url = new URL(value, base);
    if (url.origin !== base) return appPaths.home;
    const route = parseAppRoute(`${url.pathname}${url.search}`);
    if (route.id === 'not-found' || route.id === 'authentication') return appPaths.home;
    // 返回目标只保留业务需要的公开参数，外部查询字段不续传。
    const query = new URLSearchParams();
    if (route.id === 'studio' && route.view) {
      query.set('view', route.view);
      if (route.embedded) query.set('embed', '1');
    }
    if (route.id === 'workspace' && route.createProject) query.set('create', '1');
    if (route.id === 'agent' && route.projectId) query.set('project', route.projectId);
    if (route.id === 'settings' && route.projectId) query.set('project', route.projectId);
    return `${route.pathname}${query.size ? `?${query}` : ''}`;
  } catch {
    return appPaths.home;
  }
}

/** 读取认证页的 next，缺失或非法时返回默认画布入口。 */
export function readAuthReturnPath(search = window.location.search): string {
  return safeAuthReturnPath(new URLSearchParams(search).get('next'));
}

/** 构建唯一登录 URL，只保留受控的站内返回目标。 */
export function buildAuthPagePath(next?: string): string {
  const target = safeAuthReturnPath(next);
  return target === appPaths.home
    ? appPaths.login
    : `${appPaths.login}?${new URLSearchParams({ next: target })}`;
}

const EXPLICIT_LOGOUT_PAUSE_KEY = 'multimodal-canvas:pause-auto-login';

/** 主动退出登录时记录一次性标记，避免回到入口页后立刻静默重登原账号。 */
export function markExplicitLogoutAutoRedirectPause(): void {
  try {
    window.sessionStorage.setItem(EXPLICIT_LOGOUT_PAUSE_KEY, '1');
  } catch {
    // 隐私模式或受限存储不可写时降级为 URL 或手动操作，不阻塞退出流程。
  }
}

/** 读取并消费主动退出产生的一次性暂停自动跳转标记。 */
export function consumeExplicitLogoutAutoRedirectPause(): boolean {
  try {
    const paused = window.sessionStorage.getItem(EXPLICIT_LOGOUT_PAUSE_KEY) === '1';
    if (paused) window.sessionStorage.removeItem(EXPLICIT_LOGOUT_PAUSE_KEY);
    return paused;
  } catch {
    return false;
  }
}
