import type { CanvasDocument } from '@multimodal-canvas/domain';
import { Button, Input } from '@multimodal-canvas/ui';
import { Alert, Collapse, Drawer, Dropdown, Modal, Select, Tooltip } from 'antd';
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  Compass,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  GitBranch,
  HelpCircle,
  ImagePlus,
  Images,
  Layers,
  ListChecks,
  Loader2,
  LogIn,
  Menu,
  MessageSquare,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState, type MouseEvent } from 'react';

import { useImeDraft } from '../ime';
import { AccountMenu, useAccountActions } from '../navigation/AccountMenu';
import { UserCreditsBadge } from '../navigation/UserCreditsBadge';
import { AppLink, appPaths } from '../routing';
import { HOME_FAQ_ITEMS } from '../seo/site-content';
import { useWorkspacePreferences, type CanvasTheme } from '../state/workspace-preferences';
import { HomeGallery, useHomeGeneratedGallery } from './HomeGallery';
import { HomeGenerationResults } from './HomeGenerationResults';
import { HomeImageStudioView } from './HomeImageStudioView';
import {
  buildComposerCanvasDocument,
  buildTemplateCanvasDocument,
  HOME_ASPECT_RATIOS,
  HOME_PUBLIC_TEMPLATES,
  HOME_STYLE_OPTIONS,
  HOME_TEMPLATE_CATEGORIES,
  type HomePublicTemplate,
  type HomeTemplateCategory,
} from './home-templates';
import { modelSelectionKey, type HomeImageStudioController } from './use-home-image-studio';
import './home-faq.css';
import './home-page.css';

export const homeFaqItems = HOME_FAQ_ITEMS;

const FAVORITE_TEMPLATES_STORAGE_KEY = 'multimodal-canvas:home-favorite-templates';

const THEME_OPTIONS: Array<{ value: CanvasTheme; label: string }> = [
  { value: 'eye-care', label: '护眼' },
  { value: 'light', label: '明亮' },
  { value: 'dark', label: '深色' },
  { value: 'sepia', label: '暖白' },
  { value: 'contrast', label: '高对比' },
];

type HomeProjectItem = {
  id: string;
  name: string;
};

type HomeView = 'studio' | 'imageStudio' | 'assets';
type HomeTopMode = 'general' | 'drama';
type TemplateScope = 'public' | 'favorites' | 'works';

const RESOLUTION_OPTIONS = ['', '1K', '2K', '4K'] as const;

export type HomePageProps = {
  /** 当前账户最近打开的项目，只复用现有跳转路径。 */
  continueProject?: HomeProjectItem | null;
  /** 当前账户可见的项目列表，侧栏最多展示最近 5 个快捷入口。 */
  projects?: readonly HomeProjectItem[];
  /** 站内导航回调，保留外部拦截能力。 */
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** 创建项目并写入可选初始画布（不自动触发付费生成）。 */
  onCreateCanvas?: (payload: {
    name: string;
    initialCanvas?: CanvasDocument;
  }) => void | Promise<void>;
  /** 是否正在创建新画布项目。 */
  creatingCanvas?: boolean;
  /** 项目创建失败时的公开错误提示。 */
  createError?: string | null;
  /** 清除创建错误提示。 */
  onClearCreateError?: () => void;
  /** 首页直出图片控制器（由 HomeApplication 注入，避免无 Provider 的单测强依赖网络/Query）。 */
  imageStudio?: HomeImageStudioController;
  /** 生成完成后递增以刷新我的资产画廊。 */
  galleryRefreshKey?: number;
};

function readFavoriteTemplateIds(): string[] {
  if (typeof window === 'undefined') return ['lovetv-guoman-3d-storyboard'];
  try {
    const raw = window.localStorage.getItem(FAVORITE_TEMPLATES_STORAGE_KEY);
    if (raw === null) return ['lovetv-guoman-3d-storyboard'];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

function writeFavoriteTemplateIds(ids: string[]) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FAVORITE_TEMPLATES_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // 隐私模式或存储禁用不影响模板浏览。
  }
}

/** 根据模板真实 nodes/edges 渲染紧凑 SVG 拓扑图，所有字号 >= 12px。 */
function TemplateTopologySvg({ template }: { template: HomePublicTemplate }) {
  const layoutNodes = useMemo(() => {
    const xs = template.nodes.map((node) => node.position.x);
    const ys = template.nodes.map((node) => node.position.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const spanX = Math.max(maxX - minX, 1);
    const spanY = Math.max(maxY - minY, 1);
    const boxW = 136;
    const boxH = 38;
    const map = new Map<
      string,
      { x: number; y: number; w: number; h: number; node: (typeof template.nodes)[number] }
    >();
    for (const node of template.nodes) {
      const x =
        template.nodes.length === 1
          ? 202
          : 24 + ((node.position.x - minX) / spanX) * (540 - boxW - 48);
      const y = minY === maxY ? 64 : 20 + ((node.position.y - minY) / spanY) * (166 - boxH - 40);
      map.set(node.id, { x, y, w: boxW, h: boxH, node });
    }
    return map;
  }, [template.nodes]);

  const items = Array.from(layoutNodes.values());

  return (
    <svg
      className="mc-home-topology-svg"
      viewBox="0 0 540 166"
      role="img"
      aria-label={`${template.title}节点结构图`}
    >
      {template.edges.map((edge) => {
        const source = layoutNodes.get(edge.sourceNodeId);
        const target = layoutNodes.get(edge.targetNodeId);
        if (!source || !target) return null;
        const x1 = source.x + source.w;
        const y1 = source.y + source.h / 2;
        const x2 = target.x;
        const y2 = target.y + target.h / 2;
        const mx = (x1 + x2) / 2;
        return (
          <path
            key={edge.id}
            d={`M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
            className="mc-home-topology-edge"
          />
        );
      })}
      {items.map(({ x, y, w, h, node }) => (
        <g key={node.id}>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            rx={9}
            className={`mc-home-topology-node${node.mode === 'generate' ? ' is-generate' : ''}`}
          />
          <text
            x={x + w / 2}
            y={y + h / 2 + 4}
            textAnchor="middle"
            fontSize="12"
            className={`mc-home-topology-label${node.mode === 'generate' ? ' is-generate' : ''}`}
          >
            {node.label.length > 9 ? `${node.label.slice(0, 8)}…` : node.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

/** LoveTV 极简点阵工作台首页：左侧窄栏（含制图工作台与最近项目）+ 居中创作台 + 公开模板广场。 */
export function HomePage({
  continueProject = null,
  projects = [],
  onNavigate,
  onCreateCanvas,
  creatingCanvas = false,
  createError = null,
  onClearCreateError,
  imageStudio,
  galleryRefreshKey = 0,
}: HomePageProps) {
  const account = useAccountActions();
  const galleryState = useHomeGeneratedGallery(galleryRefreshKey);
  const theme = useWorkspacePreferences((state) => state.canvasTheme);
  const setTheme = useWorkspacePreferences((state) => state.setCanvasTheme);

  const [activeView, setActiveView] = useState<HomeView>('studio');
  const [topMode, setTopMode] = useState<HomeTopMode>('general');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // 居中创作台状态
  const [composerText, setComposerText] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [selectedStyle, setSelectedStyle] = useState<string | null>(null);
  const [aspectRatioIndex, setAspectRatioIndex] = useState(0);
  const [resolutionIndex, setResolutionIndex] = useState(0);
  const tempFileInputRef = useRef<HTMLInputElement | null>(null);
  const { bind: composerBinding } = useImeDraft<HTMLTextAreaElement>({
    value: composerText,
    onCommit: setComposerText,
  });

  // 公开模板广场状态
  const [templateScope, setTemplateScope] = useState<TemplateScope>('public');
  const [activeCategory, setActiveCategory] = useState<'all' | HomeTemplateCategory>('all');
  const [templateQuery, setTemplateQuery] = useState('');
  const [favoriteIds, setFavoriteIds] = useState<string[]>(readFavoriteTemplateIds);
  const [detailTemplate, setDetailTemplate] = useState<HomePublicTemplate | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const { bind: searchBinding } = useImeDraft<HTMLInputElement>({
    value: templateQuery,
    onCommit: setTemplateQuery,
  });

  // 轻量信息弹窗
  const [faqOpen, setFaqOpen] = useState(false);
  const [mcpInfoOpen, setMcpInfoOpen] = useState(false);

  const activeAspectRatio = HOME_ASPECT_RATIOS[aspectRatioIndex] ?? '16:9';
  const activeResolution = RESOLUTION_OPTIONS[resolutionIndex] || undefined;
  const selectedTemplate = useMemo(
    () => HOME_PUBLIC_TEMPLATES.find((item) => item.id === selectedTemplateId) ?? null,
    [selectedTemplateId],
  );
  const directGenerateMode = Boolean(imageStudio && !selectedTemplate);
  const modelOptions = useMemo(
    () =>
      (imageStudio?.models ?? []).map((model) => ({
        value: modelSelectionKey(model),
        label: model.group ? `${model.name} · ${model.group}` : model.name,
        model,
      })),
    [imageStudio?.models],
  );
  const recentProjects = useMemo(() => {
    const list = projects.length > 0 ? projects : continueProject ? [continueProject] : [];
    return list.slice(0, 5);
  }, [continueProject, projects]);

  const filteredTemplates = useMemo(() => {
    const normalized = templateQuery.trim().toLocaleLowerCase();
    return HOME_PUBLIC_TEMPLATES.filter((template) => {
      if (templateScope === 'favorites' && !favoriteIds.includes(template.id)) return false;
      if (activeCategory !== 'all' && template.category !== activeCategory) return false;
      if (!normalized) return true;
      const haystack = [
        template.title,
        template.description,
        template.category,
        template.kind === 'video' ? '视频' : '图片',
        template.sourceLabel,
        ...template.tags,
      ]
        .join(' ')
        .toLocaleLowerCase();
      return haystack.includes(normalized);
    });
  }, [activeCategory, favoriteIds, templateQuery, templateScope]);

  const toggleFavorite = (templateId: string) => {
    setFavoriteIds((current) => {
      const next = current.includes(templateId)
        ? current.filter((id) => id !== templateId)
        : [...current, templateId];
      writeFavoriteTemplateIds(next);
      return next;
    });
  };

  const triggerCreateCanvas = (payload: { name: string; initialCanvas?: CanvasDocument }) => {
    if (onCreateCanvas) {
      void onCreateCanvas(payload);
      return;
    }
    if (account && !account.user) {
      account.onRequestLogin();
    }
  };

  const handleComposerSubmit = () => {
    if (creatingCanvas) return;
    const trimmed = composerText.trim();
    if (selectedTemplate) {
      const initialCanvas = buildTemplateCanvasDocument(selectedTemplate, {
        userPrompt: trimmed,
        styleLabel: selectedStyle ?? undefined,
        aspectRatio: activeAspectRatio,
      });
      triggerCreateCanvas({ name: selectedTemplate.title, initialCanvas });
      return;
    }
    const initialCanvas = buildComposerCanvasDocument({
      prompt: trimmed,
      styleLabel: selectedStyle ?? undefined,
      aspectRatio: activeAspectRatio,
      mode: topMode,
    });
    const fallbackName =
      trimmed.slice(0, 20) || (topMode === 'drama' ? '新建短漫剧画布' : '新建灵感画布');
    triggerCreateCanvas({ name: fallbackName, initialCanvas });
  };

  const handleCloneTemplate = (template: HomePublicTemplate) => {
    if (creatingCanvas) return;
    const initialCanvas = buildTemplateCanvasDocument(template, {
      userPrompt: composerText.trim() || undefined,
      styleLabel: selectedStyle ?? undefined,
      aspectRatio: activeAspectRatio,
    });
    setDetailTemplate(null);
    triggerCreateCanvas({ name: template.title, initialCanvas });
  };

  const handleFillTemplate = (template: HomePublicTemplate) => {
    setSelectedTemplateId(template.id);
    if (!composerText.trim()) {
      setComposerText(template.promptPattern);
    }
    setDetailTemplate(null);
    setActiveView('studio');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleCopyPattern = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // 剪贴板受限时不抛出未捕获异常。
    }
  };

  const selectView = (view: HomeView) => {
    setActiveView(view);
    setMobileMenuOpen(false);
  };

  const handleTopModeClick = (mode: 'general' | 'drama' | 'imageStudio') => {
    if (mode === 'imageStudio') {
      selectView('imageStudio');
      return;
    }
    setTopMode(mode);
    selectView('studio');
    if (mode === 'drama') {
      setActiveCategory('短剧漫剧');
      setTemplateScope('public');
    } else if (activeCategory === '短剧漫剧') {
      setActiveCategory('all');
    }
  };

  const themeMenuItems = THEME_OPTIONS.map((option) => ({
    key: option.value,
    label: (
      <span className="mc-home-theme-option">
        <span>{option.label}</span>
        {theme === option.value && <Check size={14} aria-hidden="true" />}
      </span>
    ),
    onClick: () => setTheme(option.value),
  }));

  const quickTemplateItems = HOME_PUBLIC_TEMPLATES.slice(0, 6).map((template) => ({
    key: template.id,
    label: (
      <span className="mc-home-dropdown-row">
        <span>{template.title}</span>
        <small>{template.kind === 'video' ? '视频' : '图片'}</small>
      </span>
    ),
    onClick: () => setSelectedTemplateId(template.id),
  }));

  const quickStyleItems = [
    {
      key: '__none__',
      label: '不预设风格',
      onClick: () => setSelectedStyle(null),
    },
    ...HOME_STYLE_OPTIONS.map((option) => ({
      key: option,
      label: (
        <span className="mc-home-dropdown-row">
          <span>{option}</span>
          {selectedStyle === option && <Check size={14} aria-hidden="true" />}
        </span>
      ),
      onClick: () => setSelectedStyle(option),
    })),
  ];

  const renderRailContent = (inDrawer = false) => (
    <div className={`mc-home-rail-inner${inDrawer ? ' is-drawer' : ''}`}>
      <div className="mc-home-rail-top">
        <AppLink
          className="mc-home-brand"
          to={appPaths.home}
          aria-label="LoveTV 主页"
          onClick={(event) => {
            onNavigate?.(appPaths.home, event);
            if (!event.defaultPrevented) {
              setActiveView('studio');
              setMobileMenuOpen(false);
            }
          }}
        >
          <img
            src="/brand/lovetv-mascot.webp"
            alt=""
            width={28}
            height={28}
            className="mc-home-brand-mark"
            aria-hidden="true"
          />
          <strong>LoveTV</strong>
        </AppLink>

        <nav className="mc-home-rail-nav" aria-label="工作台导航">
          <button
            type="button"
            className="mc-home-rail-item is-create"
            disabled={creatingCanvas}
            onClick={() => {
              setMobileMenuOpen(false);
              triggerCreateCanvas({ name: '未命名画布' });
            }}
          >
            <Plus size={16} aria-hidden="true" />
            <span>新建画布</span>
          </button>

          <button
            type="button"
            className={`mc-home-rail-item${activeView === 'studio' ? ' is-active' : ''}`}
            aria-current={activeView === 'studio' ? 'page' : undefined}
            onClick={() => selectView('studio')}
          >
            <Compass size={16} aria-hidden="true" />
            <span>LoveTV 工作台</span>
          </button>

          <button
            type="button"
            className={`mc-home-rail-item is-featured${activeView === 'imageStudio' ? ' is-active' : ''}`}
            aria-current={activeView === 'imageStudio' ? 'page' : undefined}
            onClick={() => selectView('imageStudio')}
          >
            <ImagePlus size={16} aria-hidden="true" />
            <span>制图工作台</span>
            <em className="mc-home-rail-badge">新</em>
          </button>

          <button
            type="button"
            className={`mc-home-rail-item${activeView === 'assets' ? ' is-active' : ''}`}
            aria-current={activeView === 'assets' ? 'page' : undefined}
            onClick={() => selectView('assets')}
          >
            <Images size={16} aria-hidden="true" />
            <span>资产</span>
          </button>
        </nav>

        <div className="mc-home-rail-section">
          <AppLink
            className="mc-home-rail-section-link"
            to={appPaths.workspace}
            onClick={(event) => {
              setMobileMenuOpen(false);
              onNavigate?.(appPaths.workspace, event);
            }}
          >
            <FolderOpen size={15} aria-hidden="true" />
            <span>我的项目</span>
            <ChevronRight size={14} className="mc-home-rail-chevron" aria-hidden="true" />
          </AppLink>

          {recentProjects.length > 0 && (
            <div className="mc-home-recent-list" aria-label="最近项目">
              <span className="mc-home-recent-label">个人</span>
              {recentProjects.map((project) => {
                const href = appPaths.project(project.id);
                return (
                  <AppLink
                    key={project.id}
                    className="mc-home-recent-item"
                    to={href}
                    onClick={(event) => {
                      setMobileMenuOpen(false);
                      onNavigate?.(href, event);
                    }}
                  >
                    <Layers size={13} aria-hidden="true" />
                    <span>{project.name}</span>
                  </AppLink>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="mc-home-rail-footer">
        <button
          type="button"
          className="mc-home-mcp-pill"
          onClick={() => {
            setMobileMenuOpen(false);
            setMcpInfoOpen(true);
          }}
        >
          <span className="mc-home-status-dot" aria-hidden="true" />
          <span>Canvas MCP 已就绪</span>
        </button>

        <div className="mc-home-rail-tools">
          <Tooltip title="常见问题">
            <button
              type="button"
              className="mc-home-rail-icon"
              aria-label="常见问题"
              onClick={() => {
                setMobileMenuOpen(false);
                setFaqOpen(true);
              }}
            >
              <HelpCircle size={15} aria-hidden="true" />
            </button>
          </Tooltip>
          <Dropdown
            menu={{ items: themeMenuItems, selectable: true, selectedKeys: [theme] }}
            trigger={['click']}
            placement="topLeft"
          >
            <button type="button" className="mc-home-rail-icon" aria-label="切换主题">
              <Palette size={15} aria-hidden="true" />
            </button>
          </Dropdown>
          <Tooltip title="操作日志">
            <AppLink
              className="mc-home-rail-icon"
              to={appPaths.logs}
              aria-label="操作日志"
              onClick={(event) => {
                setMobileMenuOpen(false);
                onNavigate?.(appPaths.logs, event);
              }}
            >
              <ListChecks size={15} aria-hidden="true" />
            </AppLink>
          </Tooltip>
          <Tooltip title="联系我们">
            <AppLink
              className="mc-home-rail-icon"
              to={appPaths.contact}
              aria-label="联系我们"
              onClick={(event) => {
                setMobileMenuOpen(false);
                onNavigate?.(appPaths.contact, event);
              }}
            >
              <MessageSquare size={15} aria-hidden="true" />
            </AppLink>
          </Tooltip>
        </div>
      </div>
    </div>
  );

  const continueHref = continueProject ? appPaths.project(continueProject.id) : null;

  return (
    <div className="mc-home-studio-shell">
      <a className="mc-skip-link" href="#mc-page-main">
        跳到主要内容
      </a>

      <aside className="mc-home-rail" aria-label="侧边导航">
        {renderRailContent(false)}
      </aside>

      <Drawer
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        placement="left"
        size={248}
        closable={false}
        className="mc-home-mobile-drawer"
        styles={{ body: { padding: 0 } }}
      >
        {renderRailContent(true)}
      </Drawer>

      <div className="mc-home-workspace">
        <header className="mc-home-topbar">
          <div className="mc-home-topbar-left">
            <button
              type="button"
              className="mc-home-mobile-trigger"
              aria-label="打开主菜单"
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen(true)}
            >
              <Menu size={18} aria-hidden="true" />
            </button>

            <div className="mc-home-mode-tabs" role="tablist" aria-label="工作模式">
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'studio' && topMode === 'general'}
                className={
                  activeView === 'studio' && topMode === 'general' ? 'is-active' : undefined
                }
                onClick={() => handleTopModeClick('general')}
              >
                综合工作台
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'studio' && topMode === 'drama'}
                className={activeView === 'studio' && topMode === 'drama' ? 'is-active' : undefined}
                onClick={() => handleTopModeClick('drama')}
              >
                短漫剧工作台
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'imageStudio'}
                className={activeView === 'imageStudio' ? 'is-active' : undefined}
                onClick={() => handleTopModeClick('imageStudio')}
              >
                制图工作台
              </button>
            </div>
          </div>

          <div className="mc-home-topbar-right">
            {account?.user && (
              <UserCreditsBadge
                credits={account.credits}
                refreshing={account.creditsRefreshing}
                onRefresh={account.onRefreshCredits}
              />
            )}

            <Tooltip title="连接与模型设置">
              <AppLink
                className="mc-home-topbar-icon"
                to={appPaths.settings()}
                aria-label="设置"
                onClick={(event) => onNavigate?.(appPaths.settings(), event)}
              >
                <Settings size={16} aria-hidden="true" />
              </AppLink>
            </Tooltip>

            {account ? (
              <AccountMenu {...account} onNavigate={onNavigate} />
            ) : (
              <AppLink
                className="mc-home-login-pill"
                to={appPaths.workspace}
                onClick={(event) => onNavigate?.(appPaths.workspace, event)}
              >
                <LogIn size={14} aria-hidden="true" />
                <span>进入工作台</span>
              </AppLink>
            )}
          </div>
        </header>

        <main id="mc-page-main" className="mc-home-stage">
          {createError && (
            <Alert
              className="mc-home-alert"
              type="error"
              showIcon
              title={createError}
              closable={
                onClearCreateError
                  ? {
                      'aria-label': '关闭错误提示',
                      onClose: onClearCreateError,
                    }
                  : undefined
              }
            />
          )}

          {activeView === 'imageStudio' ? (
            <HomeImageStudioView
              galleryState={galleryState}
              imageStudio={imageStudio}
              busy={creatingCanvas}
              onLaunchCanvas={triggerCreateCanvas}
              onBackToStudio={() => selectView('studio')}
              onNavigate={onNavigate}
            />
          ) : activeView === 'assets' ? (
            <section className="mc-home-assets-view" aria-labelledby="mc-home-assets-title">
              <div className="mc-home-view-header">
                <div>
                  <p className="mc-home-eyebrow">ASSETS</p>
                  <h1 id="mc-home-assets-title">
                    {galleryState.status === 'anonymous' ? '灵感画廊' : '我的资产'}
                  </h1>
                  <p className="mc-home-view-lead">
                    {galleryState.status === 'anonymous'
                      ? '登录后显示当前账户的图片与视频固定版本缩略图。'
                      : '展示当前账户近期生成结果，可在项目画布中直接复用。'}
                  </p>
                </div>
                <AppLink
                  className="mc-home-ghost-link"
                  to={appPaths.workspace}
                  onClick={(event) => onNavigate?.(appPaths.workspace, event)}
                >
                  查看所有项目
                  <ArrowRight size={15} aria-hidden="true" />
                </AppLink>
              </div>
              <HomeGallery state={galleryState} />
            </section>
          ) : (
            <>
              <section className="mc-home-hero-block" aria-labelledby="mc-home-title">
                <div className="mc-home-hero-head">
                  <div className="mc-home-title-row">
                    <img
                      src="/brand/lovetv-mascot.webp"
                      alt=""
                      width={34}
                      height={34}
                      className="mc-home-title-mark"
                      aria-hidden="true"
                    />
                    <h1 id="mc-home-title">LoveTV</h1>
                  </div>
                  <p className="mc-home-subtitle">
                    {topMode === 'drama'
                      ? '短漫剧工作台 · 从公开分镜模板开始创作'
                      : '从模板或灵感开始创作，点击下方卡片预览结构并一键克隆'}
                  </p>
                  {continueProject && continueHref && (
                    <AppLink
                      className="mc-home-continue-pill"
                      to={continueHref}
                      onClick={(event) => onNavigate?.(continueHref, event)}
                    >
                      <GitBranch size={14} aria-hidden="true" />
                      <span>继续「{continueProject.name}」</span>
                      <ArrowRight size={14} aria-hidden="true" />
                    </AppLink>
                  )}
                </div>

                <div className="mc-home-composer" role="region" aria-label="快捷创作台">
                  <input
                    ref={tempFileInputRef}
                    type="file"
                    multiple
                    accept="image/*,audio/*,video/*,text/*,.md,.json"
                    aria-label="选择临时参考文件"
                    className="mc-home-hidden-file-input"
                    onChange={(event) => {
                      const files = event.target.files;
                      if (files && files.length > 0 && imageStudio) {
                        void imageStudio.uploadTempFiles(files);
                      }
                      event.target.value = '';
                    }}
                  />
                  <div className="mc-home-composer-top">
                    <Tooltip title={imageStudio ? '上传临时参考文件给模型使用' : '新建空白画布'}>
                      <button
                        type="button"
                        className="mc-home-composer-plus"
                        aria-label={imageStudio ? '上传临时参考文件' : '新建空白画布'}
                        disabled={creatingCanvas}
                        onClick={() => {
                          if (imageStudio) {
                            tempFileInputRef.current?.click();
                          } else {
                            triggerCreateCanvas({ name: '未命名画布' });
                          }
                        }}
                      >
                        <Plus size={16} aria-hidden="true" />
                      </button>
                    </Tooltip>

                    {imageStudio?.tempFiles.map((file) => (
                      <span
                        key={file.localId}
                        className={`mc-home-temp-file-chip is-${file.status}`}
                        title={file.error ?? file.name}
                      >
                        {file.previewUrl ? (
                          <img
                            src={file.previewUrl}
                            alt=""
                            className="mc-home-temp-file-thumb"
                            aria-hidden="true"
                          />
                        ) : (
                          <FileText size={13} aria-hidden="true" />
                        )}
                        <span className="mc-home-temp-file-name">{file.name}</span>
                        {file.status === 'uploading' && (
                          <span className="mc-home-temp-file-meta">
                            <Loader2 size={11} className="mc-home-spin" aria-hidden="true" />
                            {file.progress}%
                          </span>
                        )}
                        {file.status === 'error' && (
                          <span className="mc-home-temp-file-meta is-error">失败</span>
                        )}
                        <button
                          type="button"
                          aria-label={`移除参考文件 ${file.name}`}
                          onClick={() => imageStudio.removeTempFile(file.localId)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </span>
                    ))}

                    {selectedTemplate && (
                      <span className="mc-home-selected-chip">
                        <strong>模板</strong>
                        <span>{selectedTemplate.title}</span>
                        <button
                          type="button"
                          aria-label="移除已选模板"
                          onClick={() => setSelectedTemplateId(null)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </span>
                    )}

                    {selectedStyle && (
                      <span className="mc-home-selected-chip is-subtle">
                        <span>{selectedStyle}</span>
                        <button
                          type="button"
                          aria-label="移除风格预设"
                          onClick={() => setSelectedStyle(null)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </span>
                    )}
                  </div>

                  <textarea
                    rows={3}
                    className="mc-home-composer-input"
                    aria-label="创作想法或提示词"
                    placeholder={
                      directGenerateMode
                        ? '输入画面描述，点击右上上传参考图，选好模型后直接生成图片…'
                        : '点「模板」挑一个公开工作流，或直接输入你的画面与分镜想法…'
                    }
                    {...composerBinding}
                  />

                  <div className="mc-home-composer-bar">
                    <div className="mc-home-composer-actions">
                      {imageStudio && (
                        <div className="mc-home-model-picker">
                          <Select
                            className="mc-home-model-select"
                            aria-label="选择图片模型"
                            showSearch
                            optionFilterProp="label"
                            size="small"
                            variant="borderless"
                            loading={imageStudio.modelsLoading}
                            value={imageStudio.selectedModelKey}
                            placeholder={
                              imageStudio.modelsLoading
                                ? '加载模型…'
                                : imageStudio.modelsError
                                  ? '模型加载失败'
                                  : account?.user
                                    ? '无可用图片模型'
                                    : '登录后选模型'
                            }
                            popupMatchSelectWidth={280}
                            options={modelOptions}
                            onChange={(val) => imageStudio.setSelectedModelKey(val)}
                            optionRender={(option) => {
                              const model = option.data.model;
                              return (
                                <div className="mc-home-model-option">
                                  <span className="mc-home-model-option-name">
                                    {model.recommended && (
                                      <Star size={11} aria-hidden="true" className="is-rec" />
                                    )}
                                    <span>{model.name}</span>
                                  </span>
                                  {model.group && (
                                    <span className="mc-home-model-option-group">
                                      {model.group}
                                    </span>
                                  )}
                                </div>
                              );
                            }}
                            notFoundContent={
                              account?.user ? (
                                <div className="mc-home-model-empty">
                                  <span>{imageStudio.modelsError ?? '暂无可用图片模型'}</span>
                                  <AppLink
                                    to={appPaths.settings()}
                                    onClick={(event) => onNavigate?.(appPaths.settings(), event)}
                                  >
                                    前往设置
                                  </AppLink>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="mc-home-model-login-btn"
                                  onClick={() => account?.onRequestLogin()}
                                >
                                  登录后加载模型
                                </button>
                              )
                            }
                          />
                          {account?.user && (
                            <Tooltip title="刷新模型列表">
                              <button
                                type="button"
                                className="mc-home-model-refresh"
                                aria-label="刷新模型列表"
                                disabled={imageStudio.modelsLoading}
                                onClick={imageStudio.refreshModels}
                              >
                                <RefreshCw size={12} aria-hidden="true" />
                              </button>
                            </Tooltip>
                          )}
                        </div>
                      )}

                      <Dropdown menu={{ items: quickTemplateItems }} trigger={['click']}>
                        <button type="button" className="mc-home-tool-btn">
                          <Sparkles size={14} aria-hidden="true" />
                          <span>模板</span>
                        </button>
                      </Dropdown>

                      <Dropdown menu={{ items: quickStyleItems }} trigger={['click']}>
                        <button type="button" className="mc-home-tool-btn">
                          <Palette size={14} aria-hidden="true" />
                          <span>{selectedStyle ?? '风格'}</span>
                        </button>
                      </Dropdown>

                      <button
                        type="button"
                        className="mc-home-tool-btn"
                        onClick={() => selectView('assets')}
                      >
                        <Images size={14} aria-hidden="true" />
                        <span>资产</span>
                      </button>

                      <button
                        type="button"
                        className="mc-home-tool-btn"
                        aria-label={`切换画幅，当前 ${activeAspectRatio}`}
                        onClick={() =>
                          setAspectRatioIndex((idx) => (idx + 1) % HOME_ASPECT_RATIOS.length)
                        }
                      >
                        <span>{activeAspectRatio}</span>
                      </button>

                      {imageStudio && (
                        <button
                          type="button"
                          className="mc-home-tool-btn"
                          aria-label={`切换分辨率，当前 ${activeResolution ?? '默认分辨率'}`}
                          onClick={() =>
                            setResolutionIndex((idx) => (idx + 1) % RESOLUTION_OPTIONS.length)
                          }
                        >
                          <span>{activeResolution ?? '默认'}</span>
                        </button>
                      )}
                    </div>

                    {directGenerateMode && imageStudio ? (
                      <Tooltip title="使用所选模型直接生成图片">
                        <button
                          type="button"
                          className="mc-home-send-btn"
                          aria-label="生成图片"
                          disabled={imageStudio.submitting}
                          onClick={() => {
                            void imageStudio.generateImage({
                              prompt: composerText,
                              styleLabel: selectedStyle,
                              aspectRatio: activeAspectRatio,
                              resolution: activeResolution,
                            });
                          }}
                        >
                          {imageStudio.submitting ? (
                            <Loader2 size={16} className="mc-home-spin" aria-hidden="true" />
                          ) : (
                            <ArrowUp size={16} aria-hidden="true" />
                          )}
                        </button>
                      </Tooltip>
                    ) : (
                      <Tooltip title="创建画布并进入（不自动扣费生成）">
                        <button
                          type="button"
                          className="mc-home-send-btn"
                          aria-label="创建画布并进入"
                          disabled={creatingCanvas}
                          onClick={handleComposerSubmit}
                        >
                          <ArrowUp size={16} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>

                {imageStudio?.submitError && (
                  <Alert
                    className="mc-home-alert"
                    type="error"
                    showIcon
                    title={imageStudio.submitError}
                    closable={{
                      'aria-label': '关闭生成错误提示',
                      onClose: imageStudio.clearSubmitError,
                    }}
                  />
                )}

                <p className="mc-home-safe-note">
                  {directGenerateMode
                    ? '点击发送将使用所选模型直接生成图片（按上游计费）；选择「模板」后发送则创建工作流画布。'
                    : '仅创建项目与预设节点，进入画布确认模型后手动点击运行才会扣费。'}
                </p>

                {imageStudio && imageStudio.jobs.length > 0 && (
                  <HomeGenerationResults
                    jobs={imageStudio.jobs}
                    onUseAsReference={(asset) => imageStudio.attachExistingAsset(asset)}
                    onCancelJob={(runId) => void imageStudio.cancelJob(runId)}
                    onRemoveJob={imageStudio.removeJob}
                    onNavigate={onNavigate}
                  />
                )}
              </section>

              <section
                className="mc-home-templates-section"
                aria-labelledby="mc-home-templates-title"
              >
                <div className="mc-home-scope-tabs" role="tablist" aria-label="广场视图">
                  <button
                    type="button"
                    role="tab"
                    id="mc-home-templates-title"
                    aria-selected={templateScope === 'public'}
                    className={templateScope === 'public' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('public')}
                  >
                    公开模板
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={templateScope === 'favorites'}
                    className={templateScope === 'favorites' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('favorites')}
                  >
                    收藏 ({favoriteIds.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={templateScope === 'works'}
                    className={templateScope === 'works' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('works')}
                  >
                    我的作品
                  </button>
                </div>

                {templateScope === 'works' ? (
                  <div className="mc-home-inline-works">
                    <HomeGallery state={galleryState} />
                  </div>
                ) : (
                  <>
                    <div className="mc-home-filter-row">
                      <div className="mc-home-categories" role="group" aria-label="模板分类">
                        <button
                          type="button"
                          className={`mc-home-cat-chip${activeCategory === 'all' ? ' is-active' : ''}`}
                          aria-pressed={activeCategory === 'all'}
                          onClick={() => setActiveCategory('all')}
                        >
                          全部
                        </button>
                        {HOME_TEMPLATE_CATEGORIES.map((category) => (
                          <button
                            key={category}
                            type="button"
                            className={`mc-home-cat-chip${activeCategory === category ? ' is-active' : ''}`}
                            aria-pressed={activeCategory === category}
                            onClick={() => setActiveCategory(category)}
                          >
                            {category}
                          </button>
                        ))}
                      </div>

                      <div className="mc-home-search-wrap">
                        <label className="mc-home-search">
                          <span className="mc-visually-hidden">搜索公开模板</span>
                          <Input type="search" placeholder="搜索模板 / Skill" {...searchBinding} />
                          <Search size={14} aria-hidden="true" />
                        </label>
                        <Tooltip title="新建空白画布">
                          <button
                            type="button"
                            className="mc-home-circle-add"
                            aria-label="快速新建画布"
                            disabled={creatingCanvas}
                            onClick={() => triggerCreateCanvas({ name: '未命名画布' })}
                          >
                            <Plus size={16} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>

                    {filteredTemplates.length === 0 ? (
                      <div className="mc-home-empty-templates">
                        <strong>没有匹配的公开模板</strong>
                        <span>试试切换分类，或清空搜索关键词。</span>
                      </div>
                    ) : (
                      <div className="mc-home-templates-grid" role="list" aria-label="公开模板列表">
                        {filteredTemplates.map((template) => {
                          const isFav = favoriteIds.includes(template.id);
                          return (
                            <article
                              key={template.id}
                              role="listitem"
                              className="mc-home-template-card"
                            >
                              <div
                                className="mc-home-template-cover"
                                style={{
                                  background: `linear-gradient(135deg, ${template.coverGradient[0]}, ${template.coverGradient[1]})`,
                                }}
                                onClick={() => setDetailTemplate(template)}
                              >
                                {template.coverSrc && (
                                  <img
                                    src={template.coverSrc}
                                    alt=""
                                    loading="lazy"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="mc-home-template-kind">
                                  {template.kind === 'video' ? '视频' : '图片'}
                                </span>
                              </div>

                              <div className="mc-home-template-body">
                                <div className="mc-home-template-head">
                                  <button
                                    type="button"
                                    className="mc-home-template-title"
                                    onClick={() => setDetailTemplate(template)}
                                  >
                                    {template.title}
                                  </button>
                                  <button
                                    type="button"
                                    className={`mc-home-fav-btn${isFav ? ' is-active' : ''}`}
                                    aria-label={
                                      isFav
                                        ? `取消收藏 ${template.title}`
                                        : `收藏 ${template.title}`
                                    }
                                    aria-pressed={isFav}
                                    onClick={() => toggleFavorite(template.id)}
                                  >
                                    <Star
                                      size={14}
                                      fill={isFav ? 'currentColor' : 'none'}
                                      aria-hidden="true"
                                    />
                                  </button>
                                </div>

                                <p
                                  className="mc-home-template-desc"
                                  onClick={() => setDetailTemplate(template)}
                                >
                                  {template.description}
                                </p>

                                <div className="mc-home-template-meta">
                                  <span>{template.category}</span>
                                  <span className="mc-home-template-license">
                                    {template.license}
                                  </span>
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </main>
      </div>

      {/* 公开模板详情弹窗 */}
      <Modal
        open={Boolean(detailTemplate)}
        onCancel={() => {
          setDetailTemplate(null);
          setCopiedPrompt(false);
        }}
        width={680}
        footer={null}
        destroyOnHidden
        title={
          detailTemplate ? (
            <div className="mc-home-modal-title">
              <span>{detailTemplate.title}</span>
              <div className="mc-home-modal-badges">
                <span>{detailTemplate.kind === 'video' ? '视频模板' : '图片模板'}</span>
                <span>{detailTemplate.category}</span>
                <span>{detailTemplate.license}</span>
              </div>
            </div>
          ) : null
        }
      >
        {detailTemplate && (
          <div className="mc-home-modal-body">
            <p className="mc-home-modal-desc">{detailTemplate.description}</p>

            <div className="mc-home-modal-meta-row">
              <span>
                来源：
                {detailTemplate.sourceRepoUrl ? (
                  <a
                    href={detailTemplate.sourceRepoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mc-home-source-link"
                  >
                    {detailTemplate.sourceLabel}
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : (
                  <strong>{detailTemplate.sourceLabel}</strong>
                )}
              </span>
              <span>
                {detailTemplate.nodes.length} 节点 · {detailTemplate.edges.length} 连线
              </span>
            </div>

            <div className="mc-home-modal-block">
              <div className="mc-home-modal-block-head">
                <strong>工作流节点结构（脱敏预览）</strong>
              </div>
              <div className="mc-home-topology-wrap">
                <TemplateTopologySvg template={detailTemplate} />
              </div>
            </div>

            <div className="mc-home-modal-grid">
              <div className="mc-home-modal-card">
                <strong>克隆后需替换的参考槽位</strong>
                <ul>
                  {detailTemplate.referenceSlots.map((slot) => (
                    <li key={slot}>{slot}</li>
                  ))}
                </ul>
              </div>
              <div className="mc-home-modal-card">
                <strong>推荐模型（进入画布自选分组）</strong>
                <div className="mc-home-chip-wrap">
                  {detailTemplate.models.map((model) => (
                    <span key={model} className="mc-home-model-tag">
                      {model}
                    </span>
                  ))}
                </div>
                <p>不携带原账号凭据与私有素材，手动运行前不会扣费。</p>
              </div>
            </div>

            <div className="mc-home-modal-block">
              <div className="mc-home-modal-block-head">
                <strong>参考提示词范式</strong>
                <button
                  type="button"
                  className="mc-home-inline-link"
                  onClick={() => void handleCopyPattern(detailTemplate.promptPattern)}
                >
                  {copiedPrompt ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy size={13} aria-hidden="true" />
                      复制范式
                    </>
                  )}
                </button>
              </div>
              <pre className="mc-home-prompt-pre">{detailTemplate.promptPattern}</pre>
            </div>

            <div className="mc-home-modal-actions">
              <button
                type="button"
                className="mc-home-ghost-btn"
                onClick={() => toggleFavorite(detailTemplate.id)}
              >
                <Star
                  size={14}
                  fill={favoriteIds.includes(detailTemplate.id) ? 'currentColor' : 'none'}
                  aria-hidden="true"
                />
                {favoriteIds.includes(detailTemplate.id) ? '已收藏' : '收藏'}
              </button>
              <div className="mc-home-modal-actions-right">
                <Button
                  type="button"
                  className="mc-home-ghost-btn"
                  onClick={() => handleFillTemplate(detailTemplate)}
                >
                  填入创作框
                </Button>
                <Button
                  type="button"
                  className="mc-home-primary-btn"
                  disabled={creatingCanvas}
                  onClick={() => handleCloneTemplate(detailTemplate)}
                >
                  <span>克隆到我的画布</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* 常见问题弹窗 */}
      <Modal
        open={faqOpen}
        onCancel={() => setFaqOpen(false)}
        footer={null}
        width={620}
        title="常见问题"
      >
        <Collapse
          className="mc-home-faq-list"
          ghost
          expandIconPlacement="end"
          items={homeFaqItems.map((item) => ({
            key: item.question,
            label: item.question,
            children: <p>{item.answer}</p>,
          }))}
        />
      </Modal>

      {/* Canvas MCP 提示弹窗 */}
      <Modal
        open={mcpInfoOpen}
        onCancel={() => setMcpInfoOpen(false)}
        footer={null}
        width={480}
        title="Canvas MCP 已就绪"
      >
        <div className="mc-home-mcp-modal">
          <p>
            你可以通过 Canvas MCP 让 AI Agent 读取项目画布、同步角色/场景参考引用并查询运行记录。
            所有生成仍须明确指令触发，默认不会自动运行。
          </p>
          <AppLink
            className="mc-home-primary-link"
            to={appPaths.settings()}
            onClick={(event) => {
              setMcpInfoOpen(false);
              onNavigate?.(appPaths.settings(), event);
            }}
          >
            前往设置查看接入信息
            <ArrowRight size={15} aria-hidden="true" />
          </AppLink>
        </div>
      </Modal>
    </div>
  );
}
