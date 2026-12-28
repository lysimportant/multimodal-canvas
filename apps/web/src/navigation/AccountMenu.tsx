import { Button } from '@multimodal-canvas/ui';
import { Dropdown, Modal, Tooltip, type MenuProps } from 'antd';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
  type ReactNode,
} from 'react';
import {
  Activity,
  ClipboardList,
  FolderOpen,
  LogIn,
  LogOut,
  ShieldCheck,
  UserCircle,
} from 'lucide-react';
import type { AuthUser } from '../auth-client';
import { AppLink, appPaths, shouldInterceptAppLink } from '../routing';
import './account-menu.css';

/** 全站账户入口的状态与显式动作；打开菜单不修改会话。 */
export type AccountActions = {
  user: AuthUser | null;
  credits?: number;
  creditsRefreshing?: boolean;
  onRefreshCredits?: () => void;
  topUpUrl?: string;
  onOpenWallet?: () => void;
  onRequestLogin: () => void;
  onLogout: () => void;
};

/** 页面框架共享当前账户，独立组件测试未提供上下文时不显示额外入口。 */
const AccountContext = createContext<AccountActions | null>(null);

/** 将会话动作提供给普通页面导航，不依赖页面层层转发。 */
export function AccountProvider({
  value,
  children,
}: {
  value: AccountActions;
  children: ReactNode;
}) {
  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}

/** 返回当前账户动作；没有应用上下文时为 null。 */
export function useAccountActions() {
  return useContext(AccountContext);
}

/** 菜单可独立用于画布；导航回调可先保存当前项目再跳转。 */
export type AccountMenuProps = AccountActions & {
  /** 当前画布或管理页面的返回项目来源。 */
  projectId?: string | null;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** 外部面板关闭后需要恢复焦点时指向账户入口。 */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** 额外展示在账户弹出菜单中的页面动作。 */
  actions?: AccountMenuAction[];
  /** 可选：将账户触发器与相邻顶栏控件包进同一容器，使悬停整个容器都能展开账户下拉菜单。 */
  renderContainer?: (trigger: ReactNode, closeMenu: () => void) => ReactNode;
  /** 手机抽屉内只点账户按钮打开菜单，操作余额或充值时不展开。 */
  clickOnly?: boolean;
};

/** 账户弹出菜单中的可选页面动作。 */
export type AccountMenuAction = {
  key: string;
  label: string;
  icon: ReactNode;
  title?: string;
  disabled?: boolean;
  onSelect?: () => void;
  /** 使用原生二级菜单处理悬停与方向键，附加控件放在选项列表外。 */
  choices?: {
    items: { key: string; label: ReactNode; checked: boolean; onSelect: () => void }[];
    render: (list: ReactNode) => ReactNode;
  };
};

/** 显示账户资料中的头像；加载失败时保留可识别的默认账户图标。 */
function AccountAvatar({ avatarUrl }: { avatarUrl?: string | null }) {
  const [imageFailed, setImageFailed] = useState(false);

  if (!avatarUrl || imageFailed) return <UserCircle size={17} aria-hidden="true" />;

  return (
    <img
      className="mc-account-avatar"
      src={avatarUrl}
      alt=""
      aria-hidden="true"
      referrerPolicy="no-referrer"
      onError={() => setImageFailed(true)}
    />
  );
}

/** 使用库菜单提供账户入口；链接保留新标签、来源项目和跳转前保存回调。 */
export function AccountMenu({
  user,
  onRequestLogin,
  onLogout,
  onNavigate,
  projectId,
  triggerRef,
  actions = [],
  renderContainer,
  clickOnly = false,
}: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const [logoutConfirmationOpen, setLogoutConfirmationOpen] = useState(false);
  const logoutConfirmationOpenRef = useRef(false);
  const menuId = useId();

  useEffect(() => {
    setOpen(false);
    setLogoutConfirmationOpen(false);
    logoutConfirmationOpenRef.current = false;
  }, [user?.id]);

  /** 关闭确认窗口后才执行一次调用方提供的注销动作。 */
  const confirmLogout = () => {
    if (!logoutConfirmationOpenRef.current) return;
    logoutConfirmationOpenRef.current = false;
    setLogoutConfirmationOpen(false);
    onLogout();
  };

  /** 关闭注销确认窗口且不改变当前会话。 */
  const closeLogoutConfirmation = () => {
    logoutConfirmationOpenRef.current = false;
    setLogoutConfirmationOpen(false);
  };

  if (!user) {
    const loginTrigger = (
      <Tooltip title="登录账户" placement="bottom">
        <span className="mc-account-tooltip-anchor">
          <Button
            type="button"
            className="mc-navigation-icon-button mc-account-trigger"
            ref={triggerRef}
            aria-label="登录账户"
            onClick={onRequestLogin}
          >
            <LogIn size={17} aria-hidden="true" />
          </Button>
        </span>
      </Tooltip>
    );
    return renderContainer ? <>{renderContainer(loginTrigger, () => {})}</> : loginTrigger;
  }

  const links = [
    { href: appPaths.resources, label: '我的资源', icon: FolderOpen },
    { href: appPaths.runs, label: '我的任务', icon: Activity },
    { href: appPaths.logs, label: '操作日志', icon: ClipboardList },
    ...(user.role === 'admin'
      ? [{ href: appPaths.admin, label: '管理后台', icon: ShieldCheck }]
      : []),
  ];

  const accountTrigger = (
    <Button
      type="button"
      className="mc-navigation-icon-button mc-account-trigger"
      ref={triggerRef}
      aria-label="账户菜单"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      onClick={renderContainer && !clickOnly ? () => setOpen((current) => !current) : undefined}
    >
      <AccountAvatar key={user.avatarUrl ?? 'fallback'} avatarUrl={user.avatarUrl} />
    </Button>
  );

  const dropdown = (
    <Dropdown
      open={open}
      onOpenChange={setOpen}
      trigger={clickOnly ? ['click'] : renderContainer ? ['hover'] : ['hover', 'click']}
      // 父菜单缩放入场会使鼠标下的行移动，快速悬停背景时可能误切回主题。
      transitionName={actions.some((action) => action.choices) ? '' : undefined}
      mouseLeaveDelay={0.22}
      placement="bottomRight"
      autoFocus
      destroyOnHidden
      classNames={{ root: 'mc-account-dropdown' }}
      menu={{
        id: menuId,
        'aria-label': '账户操作',
        subMenuOpenDelay: 0.06,
        subMenuCloseDelay: 0.22,
        items: [
          {
            type: 'group',
            key: 'account',
            label: (
              <div className="mc-account-identity">
                <strong>{user.displayName || '我的账户'}</strong>
                <span>{user.email}</span>
                <small>{user.role === 'admin' ? '管理员' : '普通用户'}</small>
              </div>
            ),
            children: [
              ...actions.map((action): NonNullable<MenuProps['items']>[number] =>
                action.choices
                  ? {
                      key: `action:${action.key}`,
                      icon: action.icon,
                      label: action.label,
                      disabled: action.disabled,
                      popupRender: action.choices.render,
                      children: action.choices.items.map((child) => ({
                        key: `action:${action.key}:${child.key}`,
                        role: 'menuitemradio',
                        'aria-checked': child.checked,
                        label: child.label,
                        onClick: () => {
                          setOpen(false);
                          child.onSelect();
                        },
                      })),
                    }
                  : {
                      key: `action:${action.key}`,
                      icon: action.icon,
                      label: action.label,
                      title: action.title,
                      disabled: action.disabled,
                      onClick: () => {
                        setOpen(false);
                        action.onSelect?.();
                      },
                    },
              ),
              ...(actions.length > 0 ? [{ type: 'divider' as const, key: 'actions-divider' }] : []),
              ...links.map(({ href, label, icon: Icon }) => ({
                key: href,
                icon: <Icon size={16} aria-hidden="true" />,
                onClick: ({ domEvent }: Parameters<NonNullable<MenuProps['onClick']>>[0]) => {
                  // 库菜单聚焦 li；键盘激活仍经由原链接执行保存回调和新标签跳转。
                  if (domEvent.type === 'keydown') {
                    domEvent.currentTarget.querySelector<HTMLAnchorElement>('a[href]')?.click();
                  }
                },
                label: (
                  <AppLink
                    to={appPaths.withProject(href, projectId)}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(event) => {
                      const targetHref = appPaths.withProject(href, projectId);
                      // 普通点击交给画布先保存；修饰键继续采用浏览器的新标签行为。
                      if (shouldInterceptAppLink(event, targetHref, undefined, undefined)) {
                        onNavigate?.(targetHref, event);
                      }
                    }}
                  >
                    {label}
                  </AppLink>
                ),
              })),
              { type: 'divider', key: 'logout-divider' },
              {
                key: 'logout',
                label: '退出登录',
                icon: <LogOut size={16} aria-hidden="true" />,
                danger: true,
                onClick: () => {
                  if (logoutConfirmationOpenRef.current) return;
                  setOpen(false);
                  logoutConfirmationOpenRef.current = true;
                  setLogoutConfirmationOpen(true);
                },
              },
            ],
          },
        ],
      }}
    >
      {renderContainer && !clickOnly
        ? renderContainer(accountTrigger, () => setOpen(false))
        : accountTrigger}
    </Dropdown>
  );
  return (
    <>
      {renderContainer && clickOnly ? renderContainer(dropdown, () => setOpen(false)) : dropdown}
      <Modal
        open={logoutConfirmationOpen}
        title="退出登录？"
        okText="退出登录"
        cancelText="继续使用"
        okButtonProps={{ danger: true, autoInsertSpace: false }}
        cancelButtonProps={{ autoInsertSpace: false }}
        closable={false}
        destroyOnHidden
        mask={{ closable: false }}
        onCancel={closeLogoutConfirmation}
        onOk={confirmLogout}
      >
        <p>退出后需要重新登录才能继续使用当前账户。</p>
      </Modal>
    </>
  );
}
