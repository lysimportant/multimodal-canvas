import '@testing-library/jest-dom/vitest';

import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAuthSession } from '../auth-client';
import { AccountProvider, type AccountActions } from '../navigation/AccountMenu';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import { HomePage } from './HomePage';
import type { HomeImageStudioController } from './use-home-image-studio';

function makeAccountActions(overrides: Partial<AccountActions> = {}): AccountActions {
  return {
    user: {
      id: 'user-1',
      email: 'sui@example.com',
      displayName: 'Sui',
      role: 'user',
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    credits: 4280,
    creditsRefreshing: false,
    onRefreshCredits: vi.fn(),
    onRequestLogin: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  };
}

describe('HomePage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    window.scrollTo = vi.fn();
    clearAuthSession();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
  });

  afterEach(() => {
    cleanup();
    clearAuthSession();
    vi.unstubAllGlobals();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
  });

  it('renders the studio workbench shell, recent project links, and real credits in积分', () => {
    const account = makeAccountActions();
    render(
      <AccountProvider value={account}>
        <HomePage
          continueProject={{ id: 'project / 1', name: '雨夜短片' }}
          projects={[
            { id: 'project / 1', name: '雨夜短片' },
            { id: 'project-2', name: '角色定妆库' },
          ]}
        />
      </AccountProvider>,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'LoveTV' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'LoveTV 主页' }).querySelector('img')).toHaveAttribute(
      'src',
      '/brand/lovetv-mascot.webp',
    );
    expect(screen.getByRole('button', { name: /制图工作台/ })).toBeVisible();
    expect(screen.getByRole('link', { name: '我的项目' })).toHaveAttribute('href', '/workspace');
    expect(screen.getByRole('link', { name: '继续「雨夜短片」' })).toHaveAttribute(
      'href',
      '/projects/project%20%2F%201',
    );
    expect(screen.getByRole('link', { name: '角色定妆库' })).toHaveAttribute(
      'href',
      '/projects/project-2',
    );

    const creditsBadge = screen.getByRole('button', { name: /当前积分 4,280 积分/ });
    expect(creditsBadge).toHaveTextContent('4,280 积分');
    expect(document.body.textContent).not.toContain('$42.80');
  });

  it('keeps anonymous visits on public templates without requesting account APIs', () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);

    render(<HomePage />);

    expect(screen.getByRole('tab', { name: '公开模板' })).toBeVisible();
    expect(screen.getByRole('list', { name: '公开模板列表' })).toBeVisible();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('filters public templates by category and search, persists favorites, and supports detail cloning', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    render(<HomePage onCreateCanvas={onCreateCanvas} />);

    // 分类筛选
    await user.click(
      within(screen.getByRole('group', { name: '模板分类' })).getByRole('button', {
        name: '角色定妆',
      }),
    );
    const list = screen.getByRole('list', { name: '公开模板列表' });
    expect(within(list).getByText('角色纯白底三视图与换装链')).toBeVisible();
    expect(within(list).queryByText('国漫 3D 单集分镜直出流')).not.toBeInTheDocument();

    // 回到全部并搜索 MIT 开源模板
    await user.click(
      within(screen.getByRole('group', { name: '模板分类' })).getByRole('button', {
        name: '全部',
      }),
    );
    const search = screen.getByRole('searchbox', { name: '搜索公开模板' });
    await user.type(search, 'seedance-prompt-skill');
    expect(within(list).getByText('Seedance 五段式电影镜头设计')).toBeVisible();

    // 收藏并切换到收藏 tab
    await user.click(screen.getByRole('button', { name: '收藏 Seedance 五段式电影镜头设计' }));
    await user.clear(search);
    await user.click(screen.getByRole('tab', { name: /收藏/ }));
    expect(within(list).getByText('Seedance 五段式电影镜头设计')).toBeVisible();

    // 打开详情弹窗，检查开源署名、拓扑 SVG 并克隆
    await user.click(screen.getByRole('button', { name: 'Seedance 五段式电影镜头设计' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('link', { name: /songguoxs\/seedance-prompt-skill/ }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('img', { name: 'Seedance 五段式电影镜头设计节点结构图' }),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '克隆到我的画布' }));
    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const payload = onCreateCanvas.mock.calls[0]![0];
    expect(payload.name).toBe('Seedance 五段式电影镜头设计');
    expect(() => canvasDocumentSchema.parse(payload.initialCanvas)).not.toThrow();
  });

  it('fills a selected template into the composer and creates a valid draft canvas on submit', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    render(<HomePage onCreateCanvas={onCreateCanvas} />);

    await user.click(screen.getByRole('button', { name: '平视单视角无人物空场母版' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '填入创作框' }));

    const composer = screen.getByRole('region', { name: '快捷创作台' });
    expect(within(composer).getByText('平视单视角无人物空场母版')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '创建画布并进入' }));
    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const parsed = canvasDocumentSchema.parse(onCreateCanvas.mock.calls[0]![0].initialCanvas);
    expect(parsed.revision).toBe(0);
    expect(parsed.nodes.length).toBeGreaterThanOrEqual(2);
  });

  it('opens the embedded Image Studio view, switches modes, and creates a preset canvas', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    render(<HomePage onCreateCanvas={onCreateCanvas} />);

    await user.click(
      within(screen.getByRole('navigation', { name: '工作台导航' })).getByRole('button', {
        name: /制图工作台/,
      }),
    );
    expect(screen.getByRole('heading', { level: 1, name: '制图工作台' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '图生图编辑' }));
    await user.click(screen.getByRole('button', { name: '创建出图画布并进入' }));

    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const payload = onCreateCanvas.mock.calls[0]![0];
    expect(payload.name).toBe('制图 · 图生图编辑');
    const parsed = canvasDocumentSchema.parse(payload.initialCanvas);
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.edges[0]?.targetHandle).toBe('input:imageEdit');
  });

  it('opens FAQ modal with shared copy and renders gallery in Assets view', async () => {
    const user = userEvent.setup();
    render(<HomePage />);

    await user.click(screen.getByRole('button', { name: '常见问题' }));
    const faqDialog = await screen.findByRole('dialog');
    expect(within(faqDialog).getByText('LoveTV 会自动调用 API 或开始生成吗？')).toBeInTheDocument();
    await user.click(within(faqDialog).getByRole('button', { name: 'Close' }));

    await user.click(
      within(screen.getByRole('navigation', { name: '工作台导航' })).getByRole('button', {
        name: '资产',
      }),
    );
    expect(screen.getByLabelText('LoveTV 生成作品预览')).toBeVisible();
    expect(screen.getByText('原创插画与公开样片')).toBeVisible();
  });

  it('preserves onNavigate interception for workspace links', () => {
    const onNavigate = vi.fn((_href: string, event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
    });
    render(<HomePage onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('link', { name: '我的项目' }));
    expect(onNavigate).toHaveBeenCalledWith('/workspace', expect.anything());
    expect(window.location.pathname).toBe('/');
  });

  it('supports direct model image generation, temp reference file upload, and inline results when imageStudio is provided', async () => {
    const user = userEvent.setup();
    const uploadTempFiles = vi.fn(async () => undefined);
    const removeTempFile = vi.fn();
    const generateImage = vi.fn(async () => true);
    const setSelectedModelKey = vi.fn();
    const model = {
      id: 'flux-schnell',
      name: 'Flux Schnell',
      mediaTypes: ['image' as const],
      group: 'default',
      credentialId: 'cred-1',
      available: true,
      availability: 'available' as const,
    };
    const imageStudio: HomeImageStudioController = {
      models: [model],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-1\u0000flux-schnell',
      selectedModel: model,
      setSelectedModelKey,
      refreshModels: vi.fn(),
      tempFiles: [
        {
          localId: 'tmp-1',
          name: 'hero.png',
          mimeType: 'image/png',
          mediaType: 'image',
          status: 'ready',
          progress: 100,
        },
      ],
      uploadTempFiles,
      attachExistingAsset: vi.fn(),
      removeTempFile,
      clearTempFiles: vi.fn(),
      jobs: [
        {
          runId: 'run-1',
          projectId: 'proj-wb-1',
          nodeId: 'home_img_1',
          modelName: 'Flux Schnell',
          modelAlias: 'flux-schnell',
          prompt: '雪山日出',
          aspectRatio: '16:9',
          status: 'running',
          progress: 45,
          createdAt: '2026-12-19T00:00:00.000Z',
        },
      ],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(<HomePage imageStudio={imageStudio} />);

    // 临时参考文件芯片渲染与删除
    expect(screen.getByText('hero.png')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '移除参考文件 hero.png' }));
    expect(removeTempFile).toHaveBeenCalledWith('tmp-1');

    // + 按钮触发临时文件上传 input
    const fileInput = screen.getByLabelText('选择临时参考文件') as HTMLInputElement;
    const sampleFile = new File([new Uint8Array([1, 2, 3])], 'ref.png', { type: 'image/png' });
    await user.upload(fileInput, sampleFile);
    expect(uploadTempFiles).toHaveBeenCalledTimes(1);

    // 直接生成图片提交
    await user.type(screen.getByRole('textbox', { name: '创作想法或提示词' }), '雪山日出');
    await user.click(screen.getByRole('button', { name: '生成图片' }));
    expect(generateImage).toHaveBeenCalledWith({
      prompt: '雪山日出',
      styleLabel: null,
      aspectRatio: '16:9',
      resolution: undefined,
    });

    // 内嵌结果卡片渲染
    const results = screen.getByRole('region', { name: '本次生成结果' });
    expect(within(results).getByText('Flux Schnell')).toBeVisible();
    expect(within(results).getByText(/生成中 45%/)).toBeVisible();
  });
});
