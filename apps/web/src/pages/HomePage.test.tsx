import '@testing-library/jest-dom/vitest';

import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAuthSession, persistAuthSession } from '../auth-client';
import { AccountProvider, type AccountActions } from '../navigation/AccountMenu';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import { HomePage } from './HomePage';
import type { HomeGenerationJob, HomeImageStudioController } from './use-home-image-studio';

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
    window.history.replaceState(null, '', '/studio');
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
    const studio = (
      <HomePage
        continueProject={{ id: 'project / 1', name: '雨夜短片' }}
        projects={[
          { id: 'project / 1', name: '雨夜短片' },
          { id: 'project-2', name: '角色定妆库' },
        ]}
      />
    );
    const { rerender } = render(<AccountProvider value={account}>{studio}</AccountProvider>);

    expect(screen.getByRole('heading', { level: 1, name: 'LoveTV' })).toBeVisible();
    const brand = screen.getByRole('link', { name: 'LoveTV 主页' });
    expect(brand).toHaveAttribute('href', '/studio');
    expect(brand.querySelector('img')).toHaveAttribute('src', '/brand/lovetv-icon-32.png');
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

    const creditsBadge = screen.getByRole('status', { name: '当前积分' });
    expect(creditsBadge).toHaveTextContent('4,280 积分');
    expect(document.body.textContent).not.toContain('$42.80');
    expect(screen.queryByRole('button', { name: /当前积分|刷新积分/ })).not.toBeInTheDocument();

    rerender(<AccountProvider value={{ ...account, credits: 3_961.2 }}>{studio}</AccountProvider>);
    expect(creditsBadge).toHaveTextContent('3,961 积分');
    expect(account.onRefreshCredits).not.toHaveBeenCalled();
  });

  it('keeps anonymous visits on public templates without requesting account APIs', () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);

    render(<HomePage />);

    expect(screen.getByRole('tab', { name: '技能' })).toBeVisible();
    expect(screen.getByRole('list', { name: '技能列表' })).toBeVisible();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('filters skills by category and search, persists favorites, and supports detail cloning', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    render(<HomePage onCreateCanvas={onCreateCanvas} />);

    // 分类筛选
    await user.click(
      within(screen.getByRole('group', { name: '技能分类' })).getByRole('button', {
        name: '视觉资产',
      }),
    );
    const list = screen.getByRole('list', { name: '技能列表' });
    expect(within(list).getByText('角色纯白底三视图与换装')).toBeVisible();
    expect(within(list).queryByText('国漫 3D 单集分镜直出')).not.toBeInTheDocument();

    // 回到全部并搜索 MIT 开源 Skill
    await user.click(
      within(screen.getByRole('group', { name: '技能分类' })).getByRole('button', {
        name: '全部',
      }),
    );
    const search = screen.getByRole('searchbox', { name: '搜索技能' });
    await user.type(search, 'seedance-prompt-skill');
    expect(within(list).getByText('五段式电影镜头设计')).toBeVisible();

    // 收藏并切换到收藏 tab
    await user.click(screen.getByRole('button', { name: '收藏 五段式电影镜头设计' }));
    await user.clear(search);
    await user.click(screen.getByRole('tab', { name: /收藏/ }));
    expect(within(list).getByText('五段式电影镜头设计')).toBeVisible();

    // 打开详情弹窗，检查开源署名、使用方法、拓扑 SVG 并克隆
    await user.click(screen.getByRole('button', { name: '五段式电影镜头设计' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('link', { name: /songguoxs\/seedance-prompt-skill/ }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('使用方法')).toBeInTheDocument();
    expect(
      within(dialog).getByRole('img', { name: '五段式电影镜头设计节点结构图' }),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '克隆到我的画布' }));
    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const payload = onCreateCanvas.mock.calls[0]![0];
    expect(payload.name).toBe('五段式电影镜头设计');
    expect(() => canvasDocumentSchema.parse(payload.initialCanvas)).not.toThrow();
  });

  it('fills a selected skill into the composer and creates a valid draft canvas on submit', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    render(<HomePage onCreateCanvas={onCreateCanvas} />);

    await user.click(screen.getByRole('button', { name: '平视单视角无人物空场' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '填入创作框' }));

    const composer = screen.getByRole('region', { name: '快捷创作台' });
    expect(within(composer).getByText('平视单视角无人物空场')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '创建画布并进入' }));
    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const parsed = canvasDocumentSchema.parse(onCreateCanvas.mock.calls[0]![0].initialCanvas);
    expect(parsed.revision).toBe(0);
    expect(parsed.nodes.length).toBeGreaterThanOrEqual(2);
  });

  it('opens the embedded Image Studio view with MJ single-image mode and generates directly without entering canvas', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    const generateImage = vi.fn<HomeImageStudioController['generateImage']>(async () => true);
    const model = {
      id: 'midjourney-v8',
      name: 'Midjourney V8',
      mediaTypes: ['image' as const],
      group: 'MJ',
      credentialId: 'cred-mj-1',
      available: true,
      availability: 'available' as const,
    };
    const imageStudio: HomeImageStudioController = {
      models: [model],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-mj-1\u0000midjourney-v8',
      selectedModel: model,
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={imageStudio} onCreateCanvas={onCreateCanvas} />
      </AccountProvider>,
    );

    const railNav = screen.getByRole('navigation', { name: '工作台导航' });
    expect(within(railNav).getByText('推荐使用 MJ - Midjourney 模型~')).toBeVisible();
    await user.click(within(railNav).getByRole('button', { name: /制图工作台/ }));
    expect(screen.getByRole('heading', { level: 1, name: '制图工作台' })).toBeVisible();
    expect(
      within(screen.getByRole('region', { name: '制图创作台' })).queryByText(
        '推荐使用 MJ - Midjourney 模型~',
      ),
    ).not.toBeInTheDocument();
    await user.click(within(railNav).getByRole('button', { name: '关闭推荐提示' }));
    expect(screen.queryByText('推荐使用 MJ - Midjourney 模型~')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('multimodal-canvas:home-mj-tip-dismissed')).toBe('1');
    expect(screen.getByRole('button', { name: 'MJ 单图直出' })).toBeVisible();
    expect(screen.getByRole('button', { name: '图生图编辑' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '创建出图画布并进入' })).not.toBeInTheDocument();

    // Midjourney 模型把比例（--ar）与 SWCP（S / W / C / P + 模式 + 画质）统一收进 MJ 参数面板
    expect(screen.queryByRole('button', { name: /选择画面比例/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /选择清晰度/ })).not.toBeInTheDocument();
    const mjTrigger = screen.getByRole('button', { name: '调整 Midjourney 参数' });
    expect(mjTrigger).toHaveTextContent('MJ · 16:9 · S100 · W0 · C0');
    await user.click(mjTrigger);
    const mjRegion = await screen.findByRole('region', { name: 'Midjourney 参数' });
    const ratioGroup = within(mjRegion).getByRole('group', { name: '画面比例' });
    await user.click(within(ratioGroup).getByRole('button', { name: /3:4/ }));
    expect(mjTrigger).toHaveTextContent('MJ · 3:4 · S100 · W0 · C0');
    await user.type(within(mjRegion).getByLabelText('MJ 个性化代码（--p）'), 'pcode99');
    await user.type(within(mjRegion).getByRole('spinbutton', { name: '风格化程度数值' }), '250');

    await user.type(screen.getByRole('textbox', { name: '制图画面提示词' }), '赛博雨夜猫咪');
    await user.click(screen.getByRole('button', { name: '直接生成图片' }));

    expect(generateImage).toHaveBeenCalledTimes(1);
    const callArg = generateImage.mock.calls[0]![0];
    expect(callArg.prompt).toContain('赛博雨夜猫咪');
    expect(callArg.prompt).toContain('Stylized 3D Chinese anime game CG illustration');
    expect(callArg.aspectRatio).toBe('3:4');
    expect(callArg.resolution).toBeUndefined();
    expect(callArg.midjourney).toMatchObject({ profile: 'pcode99', stylize: 250 });
    expect(onCreateCanvas).not.toHaveBeenCalled();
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
    expect(window.location.pathname).toBe('/studio');
  });

  it('supports direct model image generation, temp reference file upload, and inline results when imageStudio is provided', async () => {
    const user = userEvent.setup();
    const uploadTempFiles = vi.fn(async () => undefined);
    const removeTempFile = vi.fn();
    const generateImage = vi.fn<HomeImageStudioController['generateImage']>(async () => true);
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

  it('opens hover cards for aspect ratio, resolution, and personal assets without navigating away', async () => {
    const user = userEvent.setup();
    const attachExistingAsset = vi.fn();
    persistAuthSession({
      user: {
        id: 'user-1',
        email: 'sui@example.com',
        displayName: 'Sui',
        role: 'user',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const sampleAsset = {
      id: 'asset-card-1',
      name: '主角定妆照.png',
      mediaType: 'image' as const,
      mimeType: 'image/png',
      sizeBytes: 1024,
      latestVersion: 1,
      status: 'ready' as const,
      contentUrl: '/v1/assets/asset-card-1/versions/1/content',
      tags: [],
    };
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/v1/assets')) {
        return new Response(JSON.stringify({ assets: [sampleAsset] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetcher);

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
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset,
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={imageStudio} />
      </AccountProvider>,
    );

    const composer = screen.getByRole('region', { name: '快捷创作台' });
    const controls = within(composer);

    // 比例悬浮卡片直接选择 9:16
    await user.hover(controls.getByRole('button', { name: '选择画面比例，当前 16:9' }));
    const ratioGroup = await screen.findByRole('group', { name: '画面比例' });
    await user.click(within(ratioGroup).getByRole('button', { name: /9:16/ }));
    expect(controls.getByRole('button', { name: '选择画面比例，当前 9:16' })).toBeInTheDocument();

    // 清晰度悬浮卡片直接选择 4K
    await user.hover(controls.getByRole('button', { name: '选择清晰度，当前 默认' }));
    const resGroup = await screen.findByRole('group', { name: '清晰度' });
    await user.click(within(resGroup).getByRole('button', { name: /4K/ }));
    expect(controls.getByRole('button', { name: '选择清晰度，当前 4K' })).toBeInTheDocument();

    // 资产悬浮卡片不跳转，点击直接选为参考图
    await user.hover(controls.getByRole('button', { name: '选择个人资产' }));
    const assetRegion = await screen.findByRole('region', { name: '个人资产' });
    await user.click(await within(assetRegion).findByRole('listitem', { name: /主角定妆照\.png/ }));
    expect(attachExistingAsset).toHaveBeenCalledWith(sampleAsset);
    expect(composer).toBeVisible();
  });

  it('removes the safe-note disclaimer and supports direct inline Skill usage from template cards', async () => {
    const user = userEvent.setup();
    const generateImage = vi.fn<HomeImageStudioController['generateImage']>(async () => true);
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
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(<HomePage imageStudio={imageStudio} />);

    expect(screen.queryByText(/按上游计费/)).not.toBeInTheDocument();
    expect(screen.queryByText(/仅创建项目与预设节点/)).not.toBeInTheDocument();

    // 直接点击图片 Skill 卡片上的「使用」按钮，不弹详情框，直接绑定到创作台底栏
    await user.click(screen.getByRole('button', { name: '使用 角色纯白底三视图与换装' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const composer = screen.getByRole('region', { name: '快捷创作台' });
    expect(within(composer).getByText('角色纯白底三视图与换装')).toBeVisible();

    const textarea = screen.getByRole('textbox', { name: '创作想法或提示词' });
    expect(textarea).toHaveAttribute('placeholder', expect.stringContaining('角色外观与服饰'));

    await user.type(textarea, '蓝发少女');
    await user.click(screen.getByRole('button', { name: '生成图片' }));
    expect(generateImage).toHaveBeenCalledTimes(1);
    const sentPrompt = generateImage.mock.calls[0]?.[0]?.prompt ?? '';
    expect(sentPrompt).toContain('蓝发少女');
    expect(sentPrompt).toContain('16:9 纯白背景');
    expect(sentPrompt).not.toContain('{{input}}');

    // 打开底栏「技能」Popover，按「图片」筛选并切换到另一个 Skill
    await user.click(within(composer).getByRole('button', { name: '角色纯白底三视图与换装' }));
    const skillPopover = await screen.findByRole('region', { name: '选择技能' });
    await user.click(within(skillPopover).getByRole('button', { name: /图片 \(11\)/ }));
    await user.click(within(skillPopover).getByRole('button', { name: /爆款短视频吸睛封面/ }));
    expect(within(composer).getByText('爆款短视频吸睛封面')).toBeVisible();

    // 可通过底栏清除按钮移除已选 Skill
    await user.click(within(composer).getByRole('button', { name: '移除已选技能' }));
    expect(within(composer).queryByText('爆款短视频吸睛封面')).not.toBeInTheDocument();
  });

  it('switches the model popover between image and video models based on selected skill and passes the chosen video model to the draft canvas', async () => {
    const user = userEvent.setup();
    const onCreateCanvas = vi.fn();
    const setSelectedModelKey = vi.fn();
    const setSelectedVideoModelKey = vi.fn();
    const imgModelA = {
      id: 'flux-schnell',
      name: 'Flux Schnell',
      mediaTypes: ['image' as const],
      group: 'NB生图',
      credentialId: 'cred-img-1',
      available: true,
      availability: 'available' as const,
    };
    const imgModelB = {
      id: 'gpt-image-2',
      name: 'GPT Image 2',
      mediaTypes: ['image' as const],
      group: '官方',
      credentialId: 'cred-img-2',
      available: true,
      availability: 'available' as const,
    };
    const vidModelA = {
      id: 'seedance-2.5',
      name: 'Seedance 2.5',
      mediaTypes: ['video' as const],
      group: '视频组',
      credentialId: 'cred-vid-1',
      available: true,
      availability: 'available' as const,
      recommended: true,
      recommendedOrder: 1,
    };
    const vidModelB = {
      id: 'wan-3',
      name: 'Wan 3',
      mediaTypes: ['video' as const],
      group: '视频组',
      credentialId: 'cred-vid-2',
      available: true,
      availability: 'available' as const,
    };

    const imageStudio: HomeImageStudioController = {
      models: [imgModelA, imgModelB],
      videoModels: [vidModelA, vidModelB],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-img-1\u0000flux-schnell',
      selectedModel: imgModelA,
      setSelectedModelKey,
      selectedVideoModelKey: 'cred-vid-2\u0000wan-3',
      selectedVideoModel: vidModelB,
      setSelectedVideoModelKey,
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={imageStudio} onCreateCanvas={onCreateCanvas} />
      </AccountProvider>,
    );

    const composer = screen.getByRole('region', { name: '快捷创作台' });

    // 默认未选 Skill：显示图片模型与清晰度
    expect(within(composer).getByRole('button', { name: '选择图片模型' })).toBeVisible();
    expect(within(composer).getByRole('button', { name: /选择清晰度/ })).toBeVisible();

    await user.click(within(composer).getByRole('button', { name: '选择图片模型' }));
    const imageList = await screen.findByRole('region', { name: '图片模型列表' });
    await user.click(within(imageList).getByRole('button', { name: /GPT Image 2/ }));
    expect(setSelectedModelKey).toHaveBeenCalledWith('cred-img-2\u0000gpt-image-2');

    // 选择视频 Skill：自动切换为视频模型并隐藏图片清晰度按钮
    await user.click(screen.getByRole('button', { name: '使用 短剧分镜动作导演' }));
    expect(within(composer).getByRole('button', { name: '选择视频模型' })).toBeVisible();
    expect(
      within(composer).queryByRole('button', { name: '选择图片模型' }),
    ).not.toBeInTheDocument();
    expect(within(composer).queryByRole('button', { name: /选择清晰度/ })).not.toBeInTheDocument();

    await user.click(within(composer).getByRole('button', { name: '选择视频模型' }));
    const videoList = await screen.findByRole('region', { name: '视频模型列表' });
    await user.click(within(videoList).getByRole('button', { name: /Seedance 2\.5/ }));
    expect(setSelectedVideoModelKey).toHaveBeenCalledWith('cred-vid-1\u0000seedance-2.5');

    // 提交创建视频画布：携带当前选中的视频模型 alias 与 credentialId
    await user.click(screen.getByRole('button', { name: '创建画布并进入' }));
    expect(onCreateCanvas).toHaveBeenCalledTimes(1);
    const createdCanvas = canvasDocumentSchema.parse(
      onCreateCanvas.mock.calls[0]![0].initialCanvas,
    );
    const videoNode = createdCanvas.nodes.find(
      (n) => n.data.mediaType === 'video' && n.data.mode === 'generate',
    );
    expect(videoNode?.data.modelAlias).toBe('wan-3');
    expect(videoNode?.data.credentialId).toBe('cred-vid-2');

    // 清除视频 Skill：自动切回图片模型与清晰度按钮
    await user.click(within(composer).getByRole('button', { name: '移除已选技能' }));
    expect(within(composer).getByRole('button', { name: '选择图片模型' })).toBeVisible();
    expect(within(composer).getByRole('button', { name: /选择清晰度/ })).toBeVisible();
  });

  it('shows generation jobs in a right-side stacked dock with latest on top and opens all jobs in a modal', async () => {
    const user = userEvent.setup();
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
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [
        {
          runId: 'run-latest',
          projectId: 'proj-wb-1',
          nodeId: 'home_img_3',
          modelName: 'Latest Model',
          modelAlias: 'latest-model',
          prompt: '最新作品',
          status: 'running',
          progress: 60,
          createdAt: '2026-12-19T03:00:00.000Z',
        },
        {
          runId: 'run-prev-1',
          projectId: 'proj-wb-1',
          nodeId: 'home_img_2',
          modelName: 'Older Model 1',
          modelAlias: 'older-1',
          prompt: '历史作品 1',
          status: 'failed',
          progress: 0,
          error: '超时',
          createdAt: '2026-12-19T02:00:00.000Z',
        },
        {
          runId: 'run-prev-2',
          projectId: 'proj-wb-1',
          nodeId: 'home_img_1',
          modelName: 'Older Model 2',
          modelAlias: 'older-2',
          prompt: '历史作品 2',
          status: 'cancelled',
          progress: 0,
          createdAt: '2026-12-19T01:00:00.000Z',
        },
      ],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(<HomePage imageStudio={imageStudio} />);

    // 无最近项目时仍展示中间「进入自由画布」入口
    expect(screen.getByRole('button', { name: '进入自由画布' })).toBeVisible();

    const dock = screen.getByRole('region', { name: '本次生成结果' });
    expect(within(dock).getByText('Latest Model')).toBeVisible();
    expect(within(dock).getByRole('button', { name: /查看历史记录 Older Model 1/ })).toBeVisible();
    expect(within(dock).getByRole('button', { name: /查看历史记录 Older Model 2/ })).toBeVisible();

    // 点击折叠的扑克牌可将其翻到最前面，点击「返回最新」回到最新卡片
    await user.click(within(dock).getByRole('button', { name: /查看历史记录 Older Model 1/ }));
    expect(within(dock).getByText('Older Model 1')).toBeVisible();
    expect(within(dock).getByRole('button', { name: '返回最新生成结果' })).toBeVisible();
    await user.click(within(dock).getByRole('button', { name: '返回最新生成结果' }));
    expect(within(dock).getByText('Latest Model')).toBeVisible();

    await user.click(within(dock).getByRole('button', { name: '查看全部生成结果' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('全部生成结果（3）')).toBeInTheDocument();
    expect(within(dialog).getByText('Latest Model')).toBeInTheDocument();
    expect(within(dialog).getByText('Older Model 1')).toBeInTheDocument();
    expect(within(dialog).getByText('Older Model 2')).toBeInTheDocument();
  });

  it('opens the double-column Drama Studio from the left rail below Image Studio with 45s duration and no API key setup', async () => {
    const user = userEvent.setup();
    let completeSubmission!: (ok: boolean) => void;
    const generateVideo = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          completeSubmission = resolve;
        }),
    );
    const videoModel = {
      id: 'seedance-2.5',
      name: 'Seedance 2.5',
      mediaTypes: ['video' as const],
      group: '视频组',
      credentialId: 'cred-vid-1',
      available: true,
      availability: 'available' as const,
    };
    const imageStudio: HomeImageStudioController = {
      models: [],
      videoModels: [videoModel],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: undefined,
      selectedModel: null,
      setSelectedModelKey: vi.fn(),
      selectedVideoModelKey: 'cred-vid-1\u0000seedance-2.5',
      selectedVideoModel: videoModel,
      setSelectedVideoModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      videoJobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      generateVideo,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    const account = makeAccountActions();
    const scene = (videoJobs: HomeGenerationJob[] = []) => (
      <AccountProvider value={account}>
        <HomePage imageStudio={{ ...imageStudio, videoJobs }} />
      </AccountProvider>
    );
    const view = render(scene());

    const railNav = screen.getByRole('navigation', { name: '工作台导航' });
    const railButtons = within(railNav)
      .getAllByRole('button')
      .filter((btn) => btn.getAttribute('aria-label') !== '关闭推荐提示');
    const imageStudioIndex = railButtons.findIndex((btn) =>
      btn.textContent?.includes('制图工作台'),
    );
    const dramaStudioIndex = railButtons.findIndex((btn) =>
      btn.textContent?.includes('短漫剧工作台'),
    );
    expect(imageStudioIndex).toBeGreaterThanOrEqual(0);
    expect(dramaStudioIndex).toBe(imageStudioIndex + 1);

    await user.click(railButtons[dramaStudioIndex]!);
    expect(screen.getByRole('main')).toHaveClass('is-full-bleed');
    expect(screen.getByRole('region', { name: '短漫剧创作参数' })).toBeVisible();
    expect(screen.getByRole('region', { name: '视频放映舞台' })).toBeVisible();
    expect(screen.queryByText(/配置密钥/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择视频模型' })).toBeVisible();

    await user.click(
      within(screen.getByRole('group', { name: '视频画幅比例' })).getByRole('button', {
        name: '9:16',
      }),
    );
    const resolutionGroup = screen.getByRole('group', { name: '视频清晰度' });
    expect(within(resolutionGroup).getByRole('button', { name: '2K' })).toBeVisible();
    expect(within(resolutionGroup).getByRole('button', { name: '4K' })).toBeVisible();
    await user.click(within(resolutionGroup).getByRole('button', { name: '1080p' }));
    await user.click(
      within(screen.getByRole('group', { name: '镜头时长档位' })).getByRole('button', {
        name: '45s',
      }),
    );
    expect(screen.getByText('1080p / 9:16 / 45s')).toBeVisible();

    await user.type(screen.getByRole('textbox', { name: '运镜与动作描述' }), '雨夜长镜头推进');
    await user.click(screen.getByRole('button', { name: '生成视频' }));
    expect(generateVideo).toHaveBeenCalledWith({
      prompt: '雨夜长镜头推进',
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 45,
      referenceMode: 'omni',
    });
    const expectStage = (expected: string, percent?: number) => {
      const stage = within(screen.getByRole('region', { name: '视频放映舞台' }));
      const progress = stage.getByRole('progressbar', { name: '运行进度' });
      expect(progress.parentElement).toHaveTextContent(expected);
      if (percent === undefined) {
        expect(progress).not.toHaveAttribute('value');
        expect(progress).toHaveAttribute('aria-valuetext', `${expected}，具体进度暂不可用`);
      } else {
        expect(progress).toHaveAttribute('value', String(percent));
        expect(progress.parentElement).toHaveTextContent(`${expected} ${percent}%`);
      }
      expect(stage.queryByText('视频生成失败')).not.toBeInTheDocument();
    };

    expectStage('准备中');
    await act(async () => completeSubmission(true));
    const job: HomeGenerationJob = {
      runId: 'run-current',
      projectId: 'project-video',
      nodeId: 'node-video',
      mediaType: 'video',
      modelName: videoModel.name,
      modelAlias: videoModel.id,
      prompt: '雨夜长镜头推进',
      status: 'processing',
      progress: 95,
      createdAt: '2026-12-28T00:00:00.000Z',
      videoProgress: { stage: 'running', percent: 95 },
    };
    view.rerender(scene([job]));
    expectStage('等待上游返回任务号');

    const accepted = { ...job, platformJobId: 'upstream-current' };
    view.rerender(scene([{ ...accepted, videoProgress: { stage: 'queued', percent: 0 } }]));
    expectStage('上游排队中', 0);
    for (const percent of [98, 1]) {
      view.rerender(scene([{ ...accepted, videoProgress: { stage: 'running', percent } }]));
      expectStage('生成中', percent);
    }
    view.rerender(scene([{ ...accepted, videoProgress: undefined }]));
    expectStage('上游已受理');
    view.rerender(scene([{ ...accepted, videoProgress: { stage: 'running', percent: 100 } }]));
    expectStage('等待生成结果', 100);
    view.rerender(scene([{ ...accepted, videoProgress: { stage: 'completed', percent: 100 } }]));
    expectStage('归档中');
    view.rerender(scene([{ ...accepted, status: 'archiving', videoProgress: undefined }]));
    expectStage('归档中');
    expect(screen.queryByRole('button', { name: '移除该视频记录' })).not.toBeInTheDocument();
  });

  it('shows Midjourney SWCP summary button on the main homepage composer when a Midjourney model is selected', async () => {
    const user = userEvent.setup();
    const generateImage = vi.fn<HomeImageStudioController['generateImage']>(async () => true);
    const mjModel = {
      id: 'midjourney-v8.2',
      name: 'Midjourney V8.2',
      mediaTypes: ['image' as const],
      group: 'MJ',
      credentialId: 'cred-mj-1',
      available: true,
      availability: 'available' as const,
    };
    const imageStudio: HomeImageStudioController = {
      models: [mjModel],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-mj-1\u0000midjourney-v8.2',
      selectedModel: mjModel,
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(<HomePage imageStudio={imageStudio} />);

    expect(screen.queryByRole('button', { name: /选择画面比例/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /选择清晰度/ })).not.toBeInTheDocument();
    const mjTrigger = screen.getByRole('button', { name: '调整 Midjourney 参数' });
    expect(mjTrigger).toHaveTextContent('MJ · 16:9 · S100 · W0 · C0');
    await user.click(mjTrigger);
    const mjRegion = await screen.findByRole('region', { name: 'Midjourney 参数' });
    await user.click(
      within(within(mjRegion).getByRole('group', { name: '画面比例' })).getByRole('button', {
        name: /3:4/,
      }),
    );
    await user.type(within(mjRegion).getByLabelText('MJ 个性化代码（--p）'), 'myprof');
    await user.type(screen.getByRole('textbox', { name: '创作想法或提示词' }), '星空列车');
    await user.click(screen.getByRole('button', { name: '生成图片' }));

    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: '星空列车',
      aspectRatio: '3:4',
      midjourney: { profile: 'myprof' },
    });
  });

  it('renders delete button on sidebar recent projects and invokes onDeleteProject after confirmation', async () => {
    const user = userEvent.setup();
    const onDeleteProject = vi.fn();
    render(
      <HomePage
        projects={[
          { id: 'proj-1', name: '测试画布一' },
          { id: 'proj-2', name: '测试画布二' },
        ]}
        onDeleteProject={onDeleteProject}
      />,
    );

    const deleteBtn = screen.getByRole('button', { name: '删除项目 测试画布一' });
    await user.click(deleteBtn);
    expect(onDeleteProject).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole('button', { name: /^删\s*除$/ });
    await user.click(confirmBtn);
    expect(onDeleteProject).toHaveBeenCalledTimes(1);
    expect(onDeleteProject).toHaveBeenCalledWith({ id: 'proj-1', name: '测试画布一' });
  });

  it('optimizes the homepage prompt with the selected Flagship MJ Skill via LLM, lets user pick reasoning model, auto-fills MJ params, and restores on undo', async () => {
    const user = userEvent.setup();
    const generateImage = vi.fn<HomeImageStudioController['generateImage']>(async () => true);
    const rewrittenMalePrompt =
      'Stylized 3D Chinese anime game CG illustration, donghua character art, waist-up portrait of a handsome young Chinese campus man --ar 3:4 --s 550 --w 0 --c 10 --q 1 --no photorealistic, cosplay, beard, stubble, freckles, moles, tan, bronze, caucasian, pixar';
    const expectedCleanedPrompt =
      'Stylized 3D Chinese anime game CG illustration, donghua character art, waist-up portrait of a handsome young Chinese campus man --no photorealistic, cosplay, beard, stubble, freckles, moles, tan, bronze, caucasian, pixar';
    const optimizePromptWithSkill = vi.fn(async () => ({
      ok: true as const,
      prompt: rewrittenMalePrompt,
      modelAlias: 'gpt-5-mini',
    }));
    const setSelectedTextModelKey = vi.fn();
    const mjModel = {
      id: 'midjourney-v8.2',
      name: 'Midjourney V8.2',
      mediaTypes: ['image' as const],
      group: 'MJ',
      credentialId: 'cred-mj-1',
      available: true,
      availability: 'available' as const,
    };
    const textModels = [
      {
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        mediaTypes: ['text' as const],
        group: 'default',
        credentialId: 'cred-txt-1',
        available: true,
        availability: 'available' as const,
      },
      {
        id: 'claude-sonnet-4.5',
        name: 'Claude Sonnet 4.5',
        mediaTypes: ['text' as const],
        group: 'claude',
        credentialId: 'cred-txt-2',
        available: true,
        availability: 'available' as const,
      },
    ];
    const imageStudio: HomeImageStudioController = {
      models: [mjModel],
      textModels,
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-mj-1\u0000midjourney-v8.2',
      selectedModel: mjModel,
      setSelectedModelKey: vi.fn(),
      selectedTextModelKey: 'cred-txt-1\u0000gpt-5-mini',
      selectedTextModel: textModels[0]!,
      setSelectedTextModelKey,
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      optimizingPrompt: false,
      optimizeError: null,
      clearOptimizeError: vi.fn(),
      optimizePromptWithSkill,
      generateImage,
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={imageStudio} />
      </AccountProvider>,
    );

    const controls = within(screen.getByRole('region', { name: '快捷创作台' }));

    // 选中「旗舰版 MJ 提示词（国漫白玉 CG）」
    await user.click(controls.getByRole('button', { name: '技能' }));
    const skillPopover = await screen.findByRole('region', { name: '选择技能' });
    await user.click(within(skillPopover).getByRole('button', { name: /旗舰版 MJ 提示词/ }));

    // 可切换用于改写的推理模型
    await user.click(controls.getByRole('button', { name: '选择推理模型' }));
    const textModelList = await screen.findByRole('region', { name: '推理模型列表' });
    await user.click(within(textModelList).getByRole('button', { name: /Claude Sonnet 4\.5/ }));
    expect(setSelectedTextModelKey).toHaveBeenCalledWith('cred-txt-2\u0000claude-sonnet-4.5');

    const mjTrigger = controls.getByRole('button', { name: '调整 Midjourney 参数' });
    expect(mjTrigger).toHaveTextContent('MJ · 16:9 · S100 · W0 · C0');

    const input = controls.getByRole('textbox', { name: '创作想法或提示词' });
    await user.type(input, '校园男子');
    await user.click(controls.getByRole('button', { name: '优化提示词' }));

    expect(optimizePromptWithSkill).toHaveBeenCalledTimes(1);
    expect(optimizePromptWithSkill).toHaveBeenCalledWith({
      prompt: '校园男子',
      skillId: 'midjourney-flagship-prompt',
      guidance: undefined,
      mediaType: 'image',
    });
    // 正文保留 --no，--ar/--s/--w/--c/--q 自动拆入 MJ 参数面板
    expect(input).toHaveValue(expectedCleanedPrompt);
    expect(mjTrigger).toHaveTextContent('MJ · 3:4 · S550 · W0 · C10');
    expect(controls.getByRole('button', { name: '撤销优化' })).toBeVisible();

    // 直接生成图片时发送清理后的正文和自动填入的参数
    await user.click(controls.getByRole('button', { name: '生成图片' }));
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(generateImage.mock.calls[0]![0]).toMatchObject({
      prompt: expectedCleanedPrompt,
      aspectRatio: '3:4',
      midjourney: { stylize: 550, weird: 0, chaos: 10, quality: 1 },
    });

    // 撤销优化可同时恢复用户输入与原 MJ 参数
    await user.click(controls.getByRole('button', { name: '撤销优化' }));
    expect(input).toHaveValue('校园男子');
    expect(mjTrigger).toHaveTextContent('MJ · 16:9 · S100 · W0 · C0');
  });

  it('automatically switches to 我的作品 and shows all generated assets when a job succeeds', async () => {
    persistAuthSession({
      user: { id: 'user-1', role: 'user', createdAt: '2026-12-01T00:00:00.000Z' },
    });
    const existingAssets = Array.from({ length: 5 }, (_, index) => ({
      id: `existing-${index}`,
      name: `历史作品-${index}`,
      mediaType: 'image' as const,
      mimeType: 'image/png',
      sizeBytes: 100,
      status: 'ready' as const,
      contentUrl: `/v1/assets/existing-${index}/content`,
      tags: [],
      metadata: { generated: true, runId: `run-existing-${index}` },
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          assets: existingAssets,
          total: existingAssets.length,
          page: 1,
          pageSize: 48,
        }),
      ),
    );

    const model = {
      id: 'midjourney-v8.2',
      name: 'Midjourney V8.2',
      mediaTypes: ['image' as const],
      group: 'MJ',
      credentialId: 'cred-mj-1',
      available: true,
      availability: 'available' as const,
    };
    const baseStudio: HomeImageStudioController = {
      models: [model],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-mj-1\u0000midjourney-v8.2',
      selectedModel: model,
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [
        {
          runId: 'run-new-1',
          projectId: 'proj-wb-1',
          nodeId: 'home_img_new',
          modelName: 'Midjourney V8.2',
          modelAlias: 'midjourney-v8.2',
          prompt: '校园男子',
          status: 'running',
          progress: 65,
          createdAt: '2026-12-20T02:00:00.000Z',
        },
      ],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    const { rerender } = render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={baseStudio} />
      </AccountProvider>,
    );

    // 初始仍在「技能」tab
    expect(screen.getByRole('tab', { name: '技能' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('tab', { name: '我的作品 (5)' })).toBeVisible();

    const newAsset = {
      id: 'fresh-asset-1',
      name: '新生成校园男子',
      mediaType: 'image' as const,
      mimeType: 'image/png',
      sizeBytes: 120,
      status: 'ready' as const,
      contentUrl: '/v1/assets/fresh-asset-1/content',
      tags: [],
      metadata: { generated: true, runId: 'run-new-1' },
    };

    rerender(
      <AccountProvider value={makeAccountActions()}>
        <HomePage
          imageStudio={{
            ...baseStudio,
            jobs: [
              {
                ...baseStudio.jobs[0]!,
                status: 'succeeded',
                progress: 100,
                resultAsset: newAsset,
              },
            ],
          }}
        />
      </AccountProvider>,
    );

    const worksTab = await screen.findByRole('tab', { name: '我的作品 (6)' });
    expect(worksTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('共 6 项 · 仅当前账户可见')).toBeVisible();
    expect(screen.getByRole('img', { name: '生成预览：新生成校园男子' })).toBeVisible();
    for (const item of existingAssets) {
      expect(screen.getByRole('img', { name: `生成预览：${item.name}` })).toBeVisible();
    }
  });

  it('displays live pricing on the short drama studio generate video button', async () => {
    const user = userEvent.setup();
    const videoModel = {
      id: 'seedance-2.6-bulk',
      name: 'Seedance 2.6 冲量版',
      mediaTypes: ['video' as const],
      group: '视频分组',
      credentialId: 'cred-video-1',
      available: true,
      availability: 'available' as const,
      pricingSummary: {
        billingMode: '任务按秒计费',
        headline: '15 – 25 积分 / 秒',
        compact: '15–25积分/秒',
        tiers: [
          { label: '720p 单价', price: '15 积分 / 秒' },
          { label: '1080p 单价', price: '25 积分 / 秒' },
        ],
      },
    };
    const imageStudio: HomeImageStudioController = {
      models: [],
      videoModels: [videoModel],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: undefined,
      selectedModel: null,
      setSelectedModelKey: vi.fn(),
      selectedVideoModelKey: 'cred-video-1\u0000seedance-2.6-bulk',
      selectedVideoModel: videoModel,
      setSelectedVideoModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      videoJobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      generateVideo: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    render(
      <AccountProvider value={makeAccountActions()}>
        <HomePage imageStudio={imageStudio} />
      </AccountProvider>,
    );

    const railNav = screen.getByRole('navigation', { name: '工作台导航' });
    await user.click(within(railNav).getByRole('button', { name: /短漫剧工作台/ }));

    expect(screen.getByTestId('drama-submit-price')).toHaveTextContent('约 225 积分');

    await user.click(
      within(screen.getByRole('group', { name: '视频清晰度' })).getByRole('button', {
        name: '1080p',
      }),
    );
    await user.click(
      within(screen.getByRole('group', { name: '镜头时长档位' })).getByRole('button', {
        name: '30s',
      }),
    );
    expect(screen.getByTestId('drama-submit-price')).toHaveTextContent('约 750 积分');
  });

  it('shows current model pricing in both image workbenches and falls back for MJ and unpriced models', async () => {
    const user = userEvent.setup();
    const imageModel = {
      id: 'gpt-image-2',
      name: 'GPT Image 2',
      mediaTypes: ['image' as const],
      group: '图片分组',
      credentialId: 'cred-img-1',
      available: true,
      availability: 'available' as const,
      pricingSummary: {
        billingMode: '按张计费',
        headline: '10 – 40 积分 / 张',
        compact: '10–40积分/张',
        tiers: [
          { label: '1K 一口价', price: '10 积分 / 张' },
          { label: '2K 一口价', price: '20 积分 / 张' },
          { label: '4K 一口价', price: '40 积分 / 张' },
        ],
      },
    };
    const imageStudio: HomeImageStudioController = {
      models: [imageModel],
      modelsLoading: false,
      modelsError: null,
      selectedModelKey: 'cred-img-1\u0000gpt-image-2',
      selectedModel: imageModel,
      setSelectedModelKey: vi.fn(),
      refreshModels: vi.fn(),
      tempFiles: [],
      uploadTempFiles: vi.fn(async () => undefined),
      attachExistingAsset: vi.fn(),
      removeTempFile: vi.fn(),
      clearTempFiles: vi.fn(),
      jobs: [],
      submitting: false,
      submitError: null,
      clearSubmitError: vi.fn(),
      generateImage: vi.fn(async () => true),
      cancelJob: vi.fn(async () => undefined),
      removeJob: vi.fn(),
    };

    const account = makeAccountActions();
    const renderWorkbench = (studio: HomeImageStudioController) => (
      <AccountProvider value={account}>
        <HomePage imageStudio={studio} />
      </AccountProvider>
    );
    const { rerender } = render(renderWorkbench(imageStudio));

    const studioPrice = 'home-studio-submit-price';
    const generate = screen.getByRole('button', { name: '生成图片' });
    expect(generate).toHaveClass('has-price');
    expect(within(generate).getByTestId(studioPrice)).toHaveTextContent('10–40积分/张');

    await user.hover(screen.getByRole('button', { name: /选择清晰度/ }));
    const resolution = await screen.findByRole('group', { name: '清晰度' });
    await user.click(within(resolution).getByRole('button', { name: /4K/ }));
    expect(screen.getByTestId(studioPrice)).toHaveTextContent('40 积分');
    await user.hover(generate);
    await waitFor(() =>
      expect(
        screen.getByText(/使用所选模型直接生成图片 · .*4K 一口价 40 积分 \/ 张/),
      ).toBeVisible(),
    );

    const mjModel = {
      ...imageModel,
      id: 'midjourney-v8',
      name: 'Midjourney',
      pricingSummary: { ...imageModel.pricingSummary, headline: '35 积分 / 张' },
    };
    rerender(renderWorkbench({ ...imageStudio, models: [mjModel], selectedModel: mjModel }));
    expect(screen.queryByRole('button', { name: /选择清晰度/ })).not.toBeInTheDocument();
    expect(screen.getByTestId(studioPrice)).toHaveTextContent('35 积分');

    const unpricedModel = { ...imageModel, pricingSummary: undefined };
    rerender(
      renderWorkbench({ ...imageStudio, models: [unpricedModel], selectedModel: unpricedModel }),
    );
    expect(generate).toBeEnabled();
    expect(generate).not.toHaveClass('has-price');
    expect(within(generate).queryByTestId(studioPrice)).not.toBeInTheDocument();

    rerender(renderWorkbench(imageStudio));

    const railNav = screen.getByRole('navigation', { name: '工作台导航' });
    await user.click(within(railNav).getByRole('button', { name: /制图工作台/ }));

    expect(screen.getByTestId('image-studio-submit-price')).toHaveTextContent('10–40积分/张');

    await user.click(screen.getByRole('button', { name: '文生图' }));
    await user.click(screen.getByRole('button', { name: /选择清晰度/ }));
    const resGroup = await screen.findByRole('group', { name: '清晰度' });
    await user.click(within(resGroup).getByRole('button', { name: /2K/ }));

    expect(screen.getByTestId('image-studio-submit-price')).toHaveTextContent('20 积分');
    expect(screen.getByRole('button', { name: '直接生成图片' })).toBeVisible();
  });
});
