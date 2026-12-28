import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  videoRecreationConfigSchema,
  type Asset,
  type VideoRecreationConfig,
  type VideoRecreationTemplate,
} from '@multimodal-canvas/domain';

import { clearAuthSession, persistAuthSession } from '../auth-client';
import type { ProjectResourceSearch } from '../project-resource-search';
import {
  fetchVideoRecreation,
  submitVideoRecreation,
  VideoRecreationRequestError,
  type VideoRecreationAnalysis,
} from '../video-recreation';
import { VideoRecreationPanel, type VideoRecreationPanelProps } from './VideoRecreationPanel';

vi.mock('../video-recreation', async (original) => ({
  ...(await original<typeof import('../video-recreation')>()),
  fetchVideoRecreation: vi.fn(),
  submitVideoRecreation: vi.fn(),
}));

/** 截帧解码由预览组件和浏览器回归验证；面板用例不读取真实视频。 */
vi.mock('./VideoRecreationPreviews', async (original) => ({
  ...(await original<typeof import('./VideoRecreationPreviews')>()),
  useVideoRecreationPreviews: vi.fn(() => ({ previews: new Map(), retry: vi.fn() })),
}));

/** 角色、商品和来源均使用明确版本，验证不生成隐式版本 1。 */
const assets: Asset[] = [
  {
    id: 'video-a',
    name: '完整参考视频.mp4',
    mediaType: 'video',
    mimeType: 'video/mp4',
    status: 'ready',
    contentUrl: '/video',
    sizeBytes: 100,
    latestVersion: 4,
    tags: [],
  },
  {
    id: 'image-a',
    name: '人物照片甲',
    mediaType: 'image',
    mimeType: 'image/png',
    status: 'ready',
    contentUrl: '/a',
    sizeBytes: 20,
    latestVersion: 3,
    tags: [],
  },
  {
    id: 'image-b',
    name: '人物照片乙',
    mediaType: 'image',
    mimeType: 'image/png',
    status: 'ready',
    contentUrl: '/b',
    sizeBytes: 20,
    latestVersion: 5,
    tags: [],
  },
  {
    id: 'product',
    name: '商品照片',
    mediaType: 'image',
    mimeType: 'image/png',
    status: 'ready',
    contentUrl: '/p',
    sizeBytes: 20,
    latestVersion: 2,
    tags: [],
  },
];
/** 十秒完整动作模板，角色与外观资源分离。 */
const template: VideoRecreationTemplate = {
  version: 1,
  durationSeconds: 10,
  roles: [
    { id: 'actor_a', label: '左侧人物' },
    { id: 'actor_b', label: '右侧人物' },
  ],
  shots: [
    {
      startSeconds: 0,
      endSeconds: 10,
      action: 'actor_a 递出商品，actor_b 接住',
      camera: '缓慢前推',
    },
  ],
  unknowns: ['遮挡处的手势无法确认'],
  audio: '轻微环境声',
};
/** 新节点只有冻结来源，不会自动分析。 */
const initial: VideoRecreationConfig = {
  version: 1,
  source: {
    assetId: 'video-a',
    assetVersion: 4,
    name: '完整参考视频.mp4',
    durationSeconds: 10,
    sourceNodeId: 'source-node',
  },
  bindings: [],
};
/** 服务端成功响应夹具，不能与普通反推共享。 */
const analysis: VideoRecreationAnalysis = {
  runId: 'run-a',
  assetId: 'video-a',
  assetVersion: 4,
  purpose: 'video_recreation',
  status: 'succeeded',
  modelAlias: 'vision-a',
  credentialId: 'group-a',
  summary: '两个人物完成商品传递',
  prompt: JSON.stringify(template),
};
/** 分组身份随精确模型 ID 保存，视频输入是否受支持交由 New API / 上游。 */
const models = [
  { id: 'vision-a', name: '视觉分析甲', credentialId: 'group-a', mediaTypes: ['text'] as const },
  { id: 'vision-b', name: '视觉分析乙', credentialId: 'group-b', mediaTypes: ['text'] as const },
].map((entry) => ({ ...entry, mediaTypes: [...entry.mediaTypes] }));
/** 保留旧用户字段的已保存分析，用于人物和商品编辑测试。 */
const ready: VideoRecreationConfig = {
  ...initial,
  analysis: { runId: analysis.runId, summary: analysis.summary!, template },
  productDescription: '仅确认可握持，未确认功效',
};
/** 对象卡夹具：两个人物、两个不同商品；预览解码另由浏览器和预览组件测试验证。 */
const identified: VideoRecreationConfig = {
  ...ready,
  preservedRoleIds: ['actor_a', 'actor_b'],
  analysis: {
    ...ready.analysis!,
    modelAlias: 'qwen3.8-omni-flash',
    template: {
      ...template,
      roles: template.roles.map((role) => ({ ...role, description: `${role.label}穿浅色外套` })),
      products: [
        { id: 'bottle', label: '饮水瓶', description: '透明瓶身与蓝色瓶盖' },
        { id: 'box', label: '包装盒', description: '白色长方形纸盒' },
      ],
    },
  },
};
/** 持久化待确认身份。 */
const pending = {
  idempotencyKey: 'persisted-key',
  modelAlias: 'vision-a',
  credentialId: 'group-a',
};

/** 可控异步结果，用于检验保存与付费调用的严格时序。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** 父级先同步更新配置，再等待外部保存，复现真实画布合同。 */
function Harness({
  start = initial,
  save,
  ...overrides
}: Partial<Omit<VideoRecreationPanelProps, 'config' | 'onChange'>> & {
  start?: VideoRecreationConfig;
  save?: (next: VideoRecreationConfig) => Promise<void> | void;
}) {
  const [config, setConfig] = useState(start);
  return (
    <>
      <VideoRecreationPanel
        projectId="project-a"
        assets={assets}
        models={models}
        busy={false}
        {...overrides}
        config={config}
        onChange={(next) => {
          setConfig(next);
          return save?.(next);
        }}
      />
      <output data-testid="saved">{JSON.stringify(config)}</output>
      <button
        onClick={() =>
          setConfig((current) => ({
            ...current,
            productDescription: '请求期间用户更新的用途',
            bindings: [
              { roleId: 'actor_a', assetId: 'image-b', assetVersion: 5, name: '用户新选照片' },
            ],
          }))
        }
      >
        外部修改用户字段
      </button>
      <button
        onClick={() =>
          setConfig((current) => ({
            ...current,
            request: { ...pending, idempotencyKey: 'newer-request', runId: 'newer-run' },
          }))
        }
      >
        外部替换请求
      </button>
    </>
  );
}

/** 读取父级实际配置，而不是仅断言面板临时状态。 */
function saved(): VideoRecreationConfig {
  return JSON.parse(screen.getByTestId('saved').textContent!);
}

/** 通过真实 Ant Design 下拉交互选择，不绕过保存和禁用状态。 */
async function selectOption(label: string, option: string | RegExp) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
  fireEvent.click(
    await screen.findByRole('option', {
      name:
        typeof option === 'string'
          ? new RegExp(option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          : option,
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('combobox', { name: label })).toHaveAttribute('aria-expanded', 'false'),
  );
}

beforeEach(() => {
  clearAuthSession();
  vi.mocked(fetchVideoRecreation)
    .mockReset()
    .mockResolvedValue({
      analysis: null,
      defaultModel: { modelAlias: 'vision-a', credentialId: 'group-a' },
    });
  vi.mocked(submitVideoRecreation).mockReset().mockResolvedValue(analysis);
});
afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 直接读取样式源文件，避免 Vitest 将 CSS 导入替换为空模块。 */
const panelCss = readFileSync('src/workspace/VideoRecreationPanel.css', 'utf8');

describe('短视频复刻面板', () => {
  it('分析和替换两栏铺满有限高度，各自在栏内滚动', () => {
    const styles = panelCss.match(/\.video-recreation-panel\s*\{([^}]+)\}/)?.[1];
    expect(styles).toContain('grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);');
    expect(styles).toContain('min-height: 0;');
    expect(styles).toContain('height: 100%;');
    expect(styles).toContain('overflow: hidden;');
    expect(styles).toContain('grid-column: 1 / 3;');
    const columnStyles = panelCss.match(/\.video-recreation-resources-column\s*\{([^}]+)\}/)?.[1];
    expect(columnStyles).toContain('min-height: 0;');
    expect(columnStyles).toContain('overflow-y: auto;');
    expect(panelCss).toMatch(
      /\.video-recreation-bindings\s*\{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
    expect(panelCss).toMatch(
      /\.video-recreation-object\s*\{\s*display: grid;\s*grid-template-columns:/,
    );
  });

  it('标题带专属图标，分析模型与动作同排，来源、时长和文件名保留', async () => {
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());

    const heading = screen.getByRole('heading', { name: '分析视频', level: 3 });
    expect(heading).toBeVisible();
    expect(heading.querySelector('.lucide-clapperboard')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByText('使用流程')).not.toBeInTheDocument();
    const sourceInfo = screen.getByLabelText('来源信息');
    expect(sourceInfo.parentElement).toContainElement(heading);
    expect(Array.from(sourceInfo.children, (field) => field.textContent)).toEqual([
      '来源：v4',
      '时长：10 秒',
      '文件：完整参考视频.mp4',
    ]);
    expect(sourceInfo).toBeVisible();
    expect(screen.queryByText('完整时长：10 秒')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '分析模型 ID' })).not.toBeInTheDocument();
    const model = screen.getByRole('combobox', { name: '分析模型' });
    expect(screen.queryByText('分析模型', { exact: true })).not.toBeInTheDocument();
    expect(model.closest('.video-recreation-model-actions')).toContainElement(
      screen.getByRole('button', { name: '分析整条视频' }),
    );
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeVisible();
  });

  it('来源播放器读取冻结版本，不随资源最新版本变化，分析和替换保持分栏', async () => {
    persistAuthSession({
      user: { id: 'source-preview-user', role: 'user', createdAt: '2026-10-12T00:00:00.000Z' },
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ url: '/v1/assets/video-a/versions/4/content?access_token=synthetic' }),
      );
    vi.stubGlobal('fetch', fetcher);
    const save = vi.fn();
    render(
      <Harness
        start={identified}
        save={save}
        assets={[
          { ...assets[0]!, latestVersion: 9, contentUrl: '/latest-video' },
          ...assets.slice(1),
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());

    const source = screen.getByRole('region', { name: '原视频与分析' });
    const resources = screen.getByRole('region', { name: '替换资源' });
    const video = source.querySelector('video');
    await waitFor(() =>
      expect(video).toHaveAttribute(
        'src',
        'http://localhost:3000/v1/assets/video-a/versions/4/content?access_token=synthetic',
      ),
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]![0]).toBe('http://localhost:3000/v1/assets/video-a/access-url');
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({
      version: 4,
      playback: 'preview',
    });
    expect(video).toHaveAttribute('controls');
    expect(within(source).getByLabelText('来源信息')).toHaveTextContent('来源：v4');
    expect(within(source).getByLabelText('分析模型')).toBeVisible();
    expect(within(source).queryByLabelText('左侧人物')).not.toBeInTheDocument();
    expect(within(resources).getByLabelText('左侧人物')).toBeVisible();
    expect(within(resources).getByRole('heading', { name: '场景图 · 原视频镜头' })).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('摘要与证据 Tab 只切换阅读内容，对象说明通过标题悬浮展示', async () => {
    const user = userEvent.setup();
    const save = vi.fn();
    render(<Harness start={identified} save={save} />);
    const summary = screen.getByRole('tab', { name: '整体摘要' });
    const unknowns = screen.getByRole('tab', { name: '未确认证据' });
    expect(summary).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(analysis.summary!)).toBeVisible();
    await user.click(unknowns);
    expect(unknowns).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(template.unknowns[0]!)).toBeVisible();
    await user.click(summary);
    expect(summary).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText(/本次分析模型：|分析完整时长：/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已保存整条视频分析/)).not.toBeInTheDocument();
    const role = screen.getByRole('article', { name: '人物：左侧人物' });
    expect(within(role).queryByText('左侧人物穿浅色外套')).not.toBeInTheDocument();
    await user.hover(within(role).getByRole('heading', { name: '左侧人物' }));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('左侧人物穿浅色外套');
    expect(tooltip).toHaveTextContent('出现时间：未提供可靠定位');
    await user.unhover(within(role).getByRole('heading', { name: '左侧人物' }));
    expect(save).not.toHaveBeenCalled();
    expect(saved()).toEqual(identified);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('人物下拉可按资源名称搜索，明确选中才冻结版本并保留另一人物', async () => {
    const save = vi.fn();
    render(<Harness start={identified} save={save} />);
    const select = screen.getByRole('combobox', { name: '左侧人物' });
    fireEvent.mouseDown(select);
    fireEvent.change(select, { target: { value: '照片乙' } });
    const option = await screen.findByRole('option', { name: '人物照片乙 · v5' });
    expect(screen.queryByRole('option', { name: /人物照片甲|商品照片/ })).not.toBeInTheDocument();
    expect(saved()).toEqual(identified);
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(option);
    await waitFor(() =>
      expect(saved().bindings).toEqual([
        { roleId: 'actor_a', assetId: 'image-b', assetVersion: 5, name: '人物照片乙' },
      ]),
    );
    expect(saved().preservedRoleIds).toEqual(['actor_b']);
    expect(saved().analysis).toEqual(identified.analysis);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('复用项目资料窗口查询缓存外的图片，选择只改变指定人物并冻结实际版本', async () => {
    const remote = { ...assets[1]!, id: 'remote-portrait', name: '项目新人物', latestVersion: 8 };
    const search = vi.fn<ProjectResourceSearch>().mockResolvedValue({
      assets: [remote, assets[0]!],
      total: 2,
      page: 1,
      pageSize: 50,
    });
    const productBindings = [
      {
        productId: 'bottle',
        assetId: 'product',
        assetVersion: 2,
        name: '商品照片',
        description: '仅确认可盛水',
      },
    ];
    const start = { ...identified, productBindings };
    const save = vi.fn();
    render(<Harness start={start} save={save} onSearchProjectResources={search} />);
    fireEvent.click(screen.getByRole('button', { name: '搜索左侧人物替换资源' }));
    const dialog = await screen.findByRole('dialog', { name: '选择替换图片' });
    fireEvent.change(within(dialog).getByRole('searchbox', { name: '搜索项目资料' }), {
      target: { value: '项目新人物' },
    });
    const option = await within(dialog).findByRole('button', {
      name: '添加参考资料 项目新人物 v8',
    });
    expect(search).toHaveBeenLastCalledWith({
      query: '项目新人物',
      mediaType: 'image',
      page: 1,
      signal: expect.any(AbortSignal),
    });
    expect(
      within(dialog).queryByRole('button', { name: /添加参考资料 完整参考视频/ }),
    ).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    expect(saved()).toEqual(start);
    fireEvent.click(option);
    await waitFor(() =>
      expect(saved().bindings).toEqual([
        { roleId: 'actor_a', assetId: remote.id, assetVersion: 8, name: remote.name },
      ]),
    );
    expect(screen.queryByRole('dialog', { name: '选择替换图片' })).not.toBeInTheDocument();
    expect(saved().preservedRoleIds).toEqual(['actor_b']);
    expect(saved().productBindings).toEqual(productBindings);
    expect(saved().analysis).toEqual(identified.analysis);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('商品搜索失败保留当前绑定，明确重试并选择后只替换该商品', async () => {
    const remote = { ...assets[3]!, id: 'remote-product', name: '新瓶子', latestVersion: 6 };
    const search = vi
      .fn<ProjectResourceSearch>()
      .mockRejectedValueOnce(new Error('项目资源搜索失败'))
      .mockResolvedValue({ assets: [remote], total: 1, page: 1, pageSize: 50 });
    const start = {
      ...identified,
      productBindings: [
        {
          productId: 'box',
          assetId: 'image-b',
          assetVersion: 5,
          name: '人物照片乙',
          description: '纸盒包装',
        },
      ],
    };
    const save = vi.fn();
    render(<Harness start={start} save={save} onSearchProjectResources={search} />);
    fireEvent.click(screen.getByRole('button', { name: '搜索饮水瓶替换资源' }));
    const dialog = await screen.findByRole('dialog', { name: '选择替换图片' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('项目资源搜索失败');
    expect(saved()).toEqual(start);
    expect(save).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '重试读取项目资料' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: '添加参考资料 新瓶子 v6' }));
    await waitFor(() =>
      expect(saved().productBindings).toEqual([
        ...start.productBindings,
        { productId: 'bottle', assetId: remote.id, assetVersion: 6, name: remote.name },
      ]),
    );
    expect(saved().preservedRoleIds).toEqual(start.preservedRoleIds);
    expect(saved().bindings).toEqual(start.bindings);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('冻结视频鉴权携带原版本，显示加载、解码错误及明确重试', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    persistAuthSession({
      user: { id: 'frozen-preview-user', role: 'user', createdAt: '2026-10-12T00:00:00.000Z' },
    });
    const gate = deferred<Response>();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValue(
        new Response(JSON.stringify({ url: 'https://media.example/frozen-video-retry.mp4' })),
      );
    vi.stubGlobal('fetch', fetcher);
    render(<Harness assets={[{ ...assets[0]!, latestVersion: 9 }, ...assets.slice(1)]} />);

    const source = screen.getByRole('region', { name: '原视频与分析' });
    // 地址授权尚未返回时保持播放器无源，避免把未授权的旧地址继续播放。
    const playButton = within(source).getByRole('button', { name: '播放视频' });
    fireEvent.click(playButton);
    expect(playButton).toHaveAttribute('aria-busy', 'true');
    expect(within(source).getByText('正在加载视频…')).toBeVisible();
    expect(source.querySelector('video')).not.toHaveAttribute('src');
    expect(play).not.toHaveBeenCalled();
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(fetcher.mock.calls[0]![0]).toBe('http://localhost:3000/v1/assets/video-a/access-url');
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({
      version: 4,
      playback: 'preview',
    });
    expect(fetcher.mock.calls[0]![1]?.credentials).toBe('include');
    await act(async () => {
      gate.resolve(new Response(JSON.stringify({ url: 'https://media.example/frozen-video.mp4' })));
    });
    const video = source.querySelector('video')!;
    expect(video).toHaveAttribute('src', 'https://media.example/frozen-video.mp4');
    expect(play).toHaveBeenCalledOnce();
    fireEvent.loadedMetadata(video);
    fireEvent.playing(video);
    expect(within(source).queryByText('正在加载视频…')).not.toBeInTheDocument();
    Object.defineProperty(video, 'error', { value: { code: 3 }, configurable: true });
    fireEvent.error(video);
    expect(within(source).getByText('视频加载失败')).toBeVisible();
    expect(fetcher).toHaveBeenCalledOnce();
    fireEvent.click(within(source).getByRole('button', { name: '重新加载' }));
    await waitFor(() =>
      expect(source.querySelector('video')).toHaveAttribute(
        'src',
        'https://media.example/frozen-video-retry.mp4',
      ),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({
      version: 4,
      playback: 'preview',
    });
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('分析模型只展示文本目录项，保留未知视频输入能力的文本模型', async () => {
    render(
      <Harness
        models={[
          ...models,
          {
            id: 'video-generator',
            name: '视频生成模型',
            credentialId: 'group-c',
            mediaTypes: ['video'],
          },
          {
            id: 'qwen3.8-omni-flash',
            name: 'Qwen 视频分析',
            credentialId: 'group-qwen',
            mediaTypes: ['text'],
          },
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    const select = screen.getByRole('combobox', { name: '分析模型' });
    expect(select.closest('.ant-select')).toHaveTextContent('Qwen 视频分析');
    fireEvent.mouseDown(select);
    expect(await screen.findByRole('option', { name: /视觉分析甲/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /视频生成模型/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Qwen 视频分析/ })).toBeInTheDocument();
  });

  it('默认 qwen 模型优先冻结目录中的分组，明确分析才提交', async () => {
    render(
      <Harness
        models={[
          ...models,
          {
            id: 'qwen3.8-omni-flash',
            name: 'Qwen 视频分析',
            credentialId: 'group-qwen',
            mediaTypes: ['text'],
          },
        ]}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    expect(screen.getByLabelText('分析模型').closest('.ant-select')).toHaveTextContent(
      'Qwen 视频分析',
    );
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(submitVideoRecreation).toHaveBeenCalledTimes(1));
    expect(vi.mocked(submitVideoRecreation).mock.calls[0]![2].model).toEqual({
      modelAlias: 'qwen3.8-omni-flash',
      credentialId: 'group-qwen',
    });
  });

  it('新分析默认保留未绑定人物，保存实际分析模型，商品未替换', async () => {
    vi.mocked(submitVideoRecreation).mockResolvedValue({
      ...analysis,
      modelAlias: 'qwen3.8-omni-flash',
      prompt: JSON.stringify(identified.analysis!.template),
    });
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(saved().analysis?.modelAlias).toBe('qwen3.8-omni-flash'));
    expect(saved().preservedRoleIds).toEqual(['actor_a', 'actor_b']);
    expect(screen.getByLabelText('左侧人物').closest('.ant-select')).toHaveTextContent(
      '保留原视频人物（不替换）',
    );
    expect(screen.getByLabelText('饮水瓶').closest('.ant-select')).toHaveTextContent(
      '保留原视频商品（不替换）',
    );
    expect(screen.getByText(/配置已齐备/)).toBeVisible();
    expect(saved().productBindings).toBeUndefined();
  });

  it('旧保留选择达到上限时仍保存新分析，显式清除后选择新人物且不重发分析', async () => {
    const previousRoles = Array.from({ length: 12 }, (_, index) => ({
      id: `previous_${index}`,
      label: `旧人物${index + 1}`,
    }));
    const start: VideoRecreationConfig = {
      ...ready,
      analysis: {
        ...ready.analysis!,
        template: { ...template, roles: previousRoles },
      },
      preservedRoleIds: previousRoles.map((role) => role.id),
    };
    const save = vi.fn((next: VideoRecreationConfig) => {
      videoRecreationConfigSchema.parse(next);
    });
    render(<Harness start={start} save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(saved().analysis?.modelAlias).toBe('vision-a'));
    expect(saved().analysis?.template).toEqual(template);
    expect(saved().preservedRoleIds).toEqual(start.preservedRoleIds);
    expect(videoRecreationConfigSchema.safeParse(saved()).success).toBe(true);
    expect(screen.getByLabelText('左侧人物')).toHaveValue('');
    expect(screen.queryByText(/已收到分析响应，但保存失败/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除无对应角色的保留选择' }));
    await waitFor(() => expect(saved().preservedRoleIds).toEqual([]));
    await waitFor(() => expect(screen.getByLabelText('左侧人物')).toBeEnabled());
    await selectOption('左侧人物', '保留原视频人物（不替换）');
    await waitFor(() => expect(saved().preservedRoleIds).toEqual(['actor_a']));
    await waitFor(() => expect(screen.getByLabelText('右侧人物')).toBeEnabled());
    await selectOption('右侧人物', '保留原视频人物（不替换）');
    await waitFor(() => expect(saved().preservedRoleIds).toEqual(['actor_a', 'actor_b']));
    expect(screen.getByText(/配置已齐备/)).toBeVisible();
    expect(submitVideoRecreation).toHaveBeenCalledOnce();
    expect(save).toHaveReturned();
  });

  it('已保存对象卡挂载不回写；人物可混合保留替换再恢复保留', async () => {
    const save = vi.fn();
    render(<Harness start={identified} save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
    await selectOption('左侧人物', '人物照片甲');
    await waitFor(() => expect(screen.getByLabelText('左侧人物')).toBeEnabled());
    expect(saved().preservedRoleIds).toEqual(['actor_b']);
    expect(saved().bindings[0]).toMatchObject({ roleId: 'actor_a', assetVersion: 3 });
    expect(screen.getByLabelText('右侧人物').closest('.ant-select')).toHaveTextContent(
      '保留原视频人物（不替换）',
    );
    await selectOption('左侧人物', '保留原视频人物（不替换）');
    await waitFor(() => expect(saved().bindings).toEqual([]));
    expect(saved().preservedRoleIds).toEqual(['actor_b', 'actor_a']);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('导入的重复保留选择不被默认值撑大，保存新分析后可显式改选修复', async () => {
    const start = { ...ready, preservedRoleIds: Array<string>(12).fill('actor_a') };
    const save = vi.fn((next: VideoRecreationConfig) => {
      videoRecreationConfigSchema.parse(next);
    });
    render(<Harness start={start} save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(saved().analysis?.modelAlias).toBe('vision-a'));
    expect(saved().preservedRoleIds).toEqual(start.preservedRoleIds);
    expect(screen.getByText('同一角色不能重复保留')).toBeVisible();
    expect(videoRecreationConfigSchema.safeParse(saved()).success).toBe(true);
    await waitFor(() => expect(screen.getByLabelText('左侧人物')).toBeEnabled());
    await selectOption('左侧人物', '人物照片甲');
    await waitFor(() => expect(saved().preservedRoleIds).toEqual([]));
    await waitFor(() => expect(screen.getByLabelText('右侧人物')).toBeEnabled());
    await selectOption('右侧人物', '保留原视频人物（不替换）');
    await screen.findByText(/配置已齐备/);
    expect(saved().preservedRoleIds).toEqual(['actor_b']);
    expect(submitVideoRecreation).toHaveBeenCalledOnce();
    expect(save).toHaveReturned();
  });

  it('逐商品替换及用途独立保存，另一商品仍保留，不自动分析或生成', async () => {
    render(<Harness start={identified} />);
    await selectOption('饮水瓶', '商品照片');
    await screen.findByText(/替换商品前请填写用途/);
    fireEvent.change(screen.getByLabelText('饮水瓶用途与已确认卖点'), {
      target: { value: '用户确认用于盛水' },
    });
    await waitFor(() => expect(screen.getByLabelText('包装盒')).toBeEnabled());
    expect(saved().productBindings).toEqual([
      {
        productId: 'bottle',
        assetId: 'product',
        assetVersion: 2,
        name: '商品照片',
        description: '用户确认用于盛水',
      },
    ]);
    expect(screen.getByLabelText('包装盒').closest('.ant-select')).toHaveTextContent(
      '保留原视频商品（不替换）',
    );
    expect(saved().source).toEqual(initial.source);
    await selectOption('包装盒', '人物照片乙');
    await screen.findByLabelText('包装盒用途与已确认卖点');
    fireEvent.change(screen.getByLabelText('包装盒用途与已确认卖点'), {
      target: { value: '用户确认用于外包装' },
    });
    await waitFor(() => expect(screen.getByLabelText('饮水瓶')).toBeEnabled());
    expect(saved().productBindings?.map((binding) => binding.description)).toEqual([
      '用户确认用于盛水',
      '用户确认用于外包装',
    ]);
    await selectOption('饮水瓶', '保留原视频商品（不替换）');
    await waitFor(() => expect(saved().productBindings).toHaveLength(1));
    expect(saved().productBindings?.[0]?.productId).toBe('box');
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^生成/ })).toBeNull();
  });

  it('旧单商品与新对象卡并存完整保留，明确清除后逐项选择', async () => {
    const legacyProduct = { assetId: 'product', assetVersion: 2, name: '旧图片' };
    render(<Harness start={{ ...identified, product: legacyProduct }} />);
    expect(saved().product).toEqual(legacyProduct);
    expect(screen.getByText(/旧商品替换尚未对应当前商品/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '清除旧商品绑定' }));
    await waitFor(() => expect(saved().product).toBeUndefined());
    expect(saved().productDescription).toBe(ready.productDescription);
    expect(screen.getByLabelText('饮水瓶').closest('.ant-select')).toHaveTextContent(
      '保留原视频商品（不替换）',
    );
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('无人物广告视频可以保留商品继续生成，不要求提供人物', async () => {
    render(
      <Harness
        start={{
          ...identified,
          preservedRoleIds: [],
          analysis: {
            ...identified.analysis!,
            template: { ...identified.analysis!.template, roles: [] },
          },
        }}
      />,
    );
    expect(screen.getByText('未识别到人物，可按商品继续处理。')).toBeVisible();
    expect(screen.getByText(/配置已齐备/)).toBeVisible();
    expect(screen.getByLabelText('饮水瓶').closest('.ant-select')).toHaveTextContent(
      '保留原视频商品（不替换）',
    );
  });

  it('无对应对象或重复商品绑定不静默删除，只有明确清除才移除', async () => {
    const productBindings = [
      { productId: 'bottle', assetId: 'product', assetVersion: 2, name: '甲' },
      { productId: 'bottle', assetId: 'image-b', assetVersion: 5, name: '乙' },
      { productId: 'old', assetId: 'product', assetVersion: 2, name: '旧商品' },
    ];
    render(
      <Harness
        start={{
          ...identified,
          preservedRoleIds: ['actor_a', 'actor_b', 'old_role'],
          productBindings,
        }}
      />,
    );
    expect(screen.getByLabelText('饮水瓶')).toBeDisabled();
    expect(saved().productBindings).toEqual(productBindings);
    fireEvent.click(screen.getByRole('button', { name: '清除饮水瓶的重复绑定' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '清除无对应商品的绑定' })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: '清除无对应商品的绑定' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '清除无对应角色的保留选择' })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: '清除无对应角色的保留选择' }));
    await waitFor(() => expect(saved().productBindings).toEqual([]));
    expect(saved().preservedRoleIds).toEqual(['actor_a', 'actor_b']);
  });

  it.each([
    ['未分析', initial],
    ['已有分析', ready],
  ] as const)('%s时浏览面板不分析、不生成、不改变配置', async (_state, start) => {
    const save = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(<Harness start={start} save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    const queries = vi.mocked(fetchVideoRecreation).mock.calls.length;
    expect(screen.queryByText('使用流程')).not.toBeInTheDocument();

    expect(fetchVideoRecreation).toHaveBeenCalledTimes(queries);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(saved()).toEqual(start);
    expect(screen.queryByRole('button', { name: /^生成/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled();
  });

  it('StrictMode 挂载只 GET，不分析、不生成、不回写已有配置', async () => {
    const save = vi.fn();
    render(
      <StrictMode>
        <Harness save={save} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByLabelText('来源信息')).toHaveTextContent(
      '来源：v4时长：10 秒文件：完整参考视频.mp4',
    );
    expect(screen.queryByRole('button', { name: /^生成/ })).not.toBeInTheDocument();
  });

  it('新请求保存 resolve 前不 POST，成功后逐一绑定人物且保留商品默认与说明', async () => {
    const gate = deferred<void>();
    const save = vi.fn().mockImplementationOnce(() => gate.promise);
    render(<Harness save={save} start={{ ...initial, productDescription: '原说明' }} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const key = saved().request?.idempotencyKey;
    expect(key).toBeTruthy();
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    await act(async () => gate.resolve());
    await screen.findByText(analysis.summary!);
    await waitFor(() => expect(screen.getByLabelText('左侧人物')).toBeEnabled());
    expect(saved().request).toBeUndefined();
    fireEvent.click(screen.getByRole('tab', { name: '未确认证据' }));
    expect(screen.getByText('遮挡处的手势无法确认')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: '整体摘要' }));
    expect(screen.getByText(analysis.summary!)).toBeVisible();
    expect(screen.queryByText('查看完整模板、镜头动作与台词')).not.toBeInTheDocument();
    await selectOption('左侧人物', '人物照片甲');
    await waitFor(() => expect(screen.getByLabelText('右侧人物')).toBeEnabled());
    await selectOption('右侧人物', '人物照片乙');
    await waitFor(() => expect(saved().bindings).toHaveLength(2));
    expect(saved().bindings.map((binding) => binding.assetVersion)).toEqual([3, 5]);
    expect(saved().source).toEqual(initial.source);
    expect(saved().product).toBeUndefined();
    expect(saved().productDescription).toBe('原说明');
    expect(submitVideoRecreation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(submitVideoRecreation).mock.calls[0]![2].idempotencyKey).toBe(key);
  });
  it('分析台词完整保留在配置中，中栏不重复展示镜头与台词编辑', () => {
    const withDialogue: VideoRecreationConfig = {
      ...ready,
      analysis: {
        ...ready.analysis!,
        template: {
          ...template,
          dialogue: [
            { startSeconds: 2, endSeconds: 3, speakerId: 'actor_a', text: '试试这个。' },
            { startSeconds: 5, endSeconds: 6, text: '好的。' },
          ],
        },
      },
    };
    render(<Harness start={withDialogue} />);
    expect(saved().analysis?.template.dialogue).toEqual(withDialogue.analysis!.template.dialogue);
    const resources = screen.getByRole('region', { name: '替换资源' });
    expect(within(resources).queryByText('查看完整模板、镜头动作与台词')).not.toBeInTheDocument();
    expect(within(resources).queryByText(/试试这个。|好的。/)).not.toBeInTheDocument();
  });

  it('首次身份保存失败不 POST，同键确认也必须等待再次保存', async () => {
    const gate = deferred<void>();
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error('磁盘保存失败'))
      .mockImplementationOnce(() => gate.promise);
    render(<Harness save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await screen.findByText(/保存请求失败，未发送分析/);
    const key = saved().request?.idempotencyKey;
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认原分析请求' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    await act(async () => gate.resolve());
    await waitFor(() => expect(submitVideoRecreation).toHaveBeenCalledTimes(1));
    expect(vi.mocked(submitVideoRecreation).mock.calls[0]![2].idempotencyKey).toBe(key);
  });

  it('网络未知保留键、模型和凭据，恢复使用同键且禁止中途改输入', async () => {
    vi.mocked(submitVideoRecreation)
      .mockRejectedValueOnce(new TypeError('网络中断'))
      .mockResolvedValueOnce(analysis);
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await screen.findByText('网络中断');
    const frozen = { ...saved().request };
    expect(screen.getByLabelText('分析模型')).toBeDisabled();
    expect(screen.getByLabelText('商品用途与已确认卖点')).toBeDisabled();
    expect(screen.getByRole('button', { name: '确认原分析请求' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '确认原分析请求' }));
    await screen.findByText(analysis.summary!);
    expect(
      vi
        .mocked(submitVideoRecreation)
        .mock.calls.map((call) => ({ idempotencyKey: call[2].idempotencyKey, ...call[2].model })),
    ).toEqual([frozen, frozen]);
  });

  it('服务端明确不支持视频时展示原错误，清除请求并允许换模型', async () => {
    vi.mocked(submitVideoRecreation).mockRejectedValue(
      new VideoRecreationRequestError('所选模型不支持视频输入', 400),
    );
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await screen.findByText('所选模型不支持视频输入');
    await waitFor(() => expect(screen.getByLabelText('分析模型')).toBeEnabled());
    expect(saved().request).toBeUndefined();
    await selectOption('分析模型', /视觉分析乙/);
    expect(screen.getByLabelText('分析模型').closest('.ant-select')).toHaveTextContent(
      '视觉分析乙',
    );
  });

  it('重载有 runId 时只查原运行，并轮询至完成', async () => {
    vi.mocked(fetchVideoRecreation)
      .mockResolvedValueOnce({ analysis: { ...analysis, status: 'running' } })
      .mockResolvedValue({ analysis });
    render(<Harness start={{ ...initial, request: { ...pending, runId: 'run-a' } }} />);
    await waitFor(() => expect(fetchVideoRecreation).toHaveBeenCalledTimes(1));
    await screen.findByText(analysis.summary!, {}, { timeout: 3000 });
    const pinned = vi.mocked(fetchVideoRecreation).mock.calls.filter((call) => call[2]?.runId);
    expect(pinned).toHaveLength(2);
    expect(pinned.every((call) => call[2]?.runId === 'run-a')).toBe(true);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(saved().request).toBeUndefined();
  });

  it('重载无 runId 不采用其他最新结果，不自动 POST，缺失来源也可同键恢复', async () => {
    vi.mocked(fetchVideoRecreation).mockResolvedValue({ analysis });
    render(<Harness start={{ ...initial, request: pending }} assets={[]} models={[]} />);
    await screen.findByText(/原请求结果尚未确认/);
    expect(saved().analysis).toBeUndefined();
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '确认原分析请求' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '确认原分析请求' }));
    await waitFor(() => expect(submitVideoRecreation).toHaveBeenCalledTimes(1));
    expect(vi.mocked(submitVideoRecreation).mock.calls[0]![2]).toMatchObject({
      idempotencyKey: pending.idempotencyKey,
      model: { modelAlias: pending.modelAlias, credentialId: pending.credentialId },
    });
  });

  it('最新成功分析必须明确采用，保存的分析不被挂载查询覆盖', async () => {
    vi.mocked(fetchVideoRecreation).mockResolvedValue({ analysis });
    const save = vi.fn();
    render(
      <Harness
        start={{
          ...ready,
          analysis: { ...ready.analysis!, runId: 'saved-run', summary: '用户保存的摘要' },
        }}
        save={save}
      />,
    );
    await screen.findByRole('button', { name: '采用已有分析' });
    expect(saved().analysis?.summary).toBe('用户保存的摘要');
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '采用已有分析' }));
    await waitFor(() => expect(saved().analysis?.summary).toBe(analysis.summary));
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('已有成功分析不冒充新分析，明确换模型后提交新的冻结身份', async () => {
    const next = {
      ...analysis,
      runId: 'new-analysis',
      modelAlias: 'vision-b',
      credentialId: 'group-b',
    };
    vi.mocked(fetchVideoRecreation).mockResolvedValue({ analysis });
    vi.mocked(submitVideoRecreation).mockResolvedValue(next);
    render(<Harness start={ready} />);
    await waitFor(() => expect(fetchVideoRecreation).toHaveBeenCalled());
    expect(screen.queryByText(/已保存整条视频分析/)).not.toBeInTheDocument();
    await selectOption('分析模型', /视觉分析乙/);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(saved().analysis?.runId).toBe('new-analysis'));
    expect(submitVideoRecreation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(submitVideoRecreation).mock.calls[0]![2]).toMatchObject({
      idempotencyKey: expect.any(String),
      model: { modelAlias: 'vision-b', credentialId: 'group-b' },
    });
  });

  it('晚到的成功响应合并最新人物与商品说明，不覆盖请求期间的用户修改', async () => {
    const gate = deferred<VideoRecreationAnalysis>();
    vi.mocked(submitVideoRecreation).mockReturnValue(gate.promise);
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(submitVideoRecreation).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '外部修改用户字段' }));
    await act(async () => gate.resolve(analysis));
    await screen.findByText(analysis.summary!);
    expect(saved().productDescription).toBe('请求期间用户更新的用途');
    expect(saved().bindings).toEqual([
      { roleId: 'actor_a', assetId: 'image-b', assetVersion: 5, name: '用户新选照片' },
    ]);
  });

  it.each(['running', 'succeeded'] as const)(
    '已知 %s 响应保存失败只恢复保存，绝不重复 POST',
    async (status) => {
      vi.mocked(submitVideoRecreation).mockResolvedValue({ ...analysis, status });
      vi.mocked(fetchVideoRecreation).mockImplementation(async (_target, _base, options) =>
        options?.runId
          ? { analysis: { ...analysis, status: 'running' } }
          : { analysis: null, defaultModel: { modelAlias: 'vision-a', credentialId: 'group-a' } },
      );
      const save = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('保存响应失败'))
        .mockResolvedValue(undefined);
      render(<Harness save={save} />);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled(),
      );
      fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
      await screen.findByText(/已收到分析响应，但保存失败/);
      expect(screen.getByLabelText('分析模型')).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '外部修改用户字段' }));
      fireEvent.click(screen.getByRole('button', { name: '保存已返回分析' }));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
      expect(submitVideoRecreation).toHaveBeenCalledTimes(1);
      expect(saved().productDescription).toBe('请求期间用户更新的用途');
      if (status === 'running') expect(saved().request).toMatchObject({ runId: 'run-a' });
      else expect(saved().analysis?.runId).toBe('run-a');
    },
  );

  it('旧请求响应不能覆盖新请求身份', async () => {
    const gate = deferred<VideoRecreationAnalysis>();
    vi.mocked(submitVideoRecreation).mockReturnValue(gate.promise);
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(submitVideoRecreation).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '外部替换请求' }));
    await act(async () => gate.resolve(analysis));
    expect(saved().analysis).toBeUndefined();
    expect(saved().request?.runId).toBe('newer-run');
  });

  it('归档、缺失和无版本资源保留原绑定并报告，不静默回退版本 1', async () => {
    const config = {
      ...ready,
      bindings: [{ roleId: 'actor_a', assetId: 'missing', assetVersion: 8, name: '已删除的人物' }],
    };
    const save = vi.fn();
    render(
      <Harness
        start={config}
        save={save}
        assets={[assets[0]!, { ...assets[1]!, latestVersion: undefined }]}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '左侧人物' }));
    expect(
      await screen.findByRole('option', { name: /人物照片甲（缺少版本，请刷新）/ }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('已删除的人物：资源不可用，请刷新资源或重新选择')).toBeVisible();
    expect(saved().bindings).toEqual(config.bindings);
    expect(save).not.toHaveBeenCalled();
    expect(screen.queryByText(/配置已齐备/)).not.toBeInTheDocument();
  });

  it('未知角色与重复角色绑定完整保留，只有明确清除按钮才移除', async () => {
    const bindings = [
      { roleId: 'actor_a', assetId: 'image-a', assetVersion: 3, name: '人物照片甲' },
      { roleId: 'actor_a', assetId: 'image-b', assetVersion: 5, name: '人物照片乙' },
      { roleId: 'old_role', assetId: 'image-a', assetVersion: 3, name: '旧角色' },
    ];
    render(<Harness start={{ ...ready, bindings }} />);
    expect(screen.getByLabelText('左侧人物')).toBeDisabled();
    expect(saved().bindings).toEqual(bindings);
    fireEvent.click(screen.getByRole('button', { name: '清除左侧人物的重复绑定' }));
    await waitFor(() => expect(saved().bindings).toEqual([bindings[2]]));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '清除无对应角色的绑定' })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: '清除无对应角色的绑定' }));
    await waitFor(() => expect(saved().bindings).toEqual([]));
  });

  it('人物与商品上传使用返回的真实版本，无版本上传提示刷新且不绑定', async () => {
    const upload = vi
      .fn()
      .mockResolvedValueOnce({ ...assets[1], latestVersion: undefined })
      .mockResolvedValueOnce(assets[1])
      .mockResolvedValueOnce(assets[3]);
    render(<Harness start={ready} onUploadResource={upload} />);
    const file = new File(['image'], 'portrait.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('上传左侧人物图片'), { target: { files: [file] } });
    await screen.findByText('图片资源或版本尚未就绪，请刷新资源后重新选择');
    expect(saved().bindings).toEqual([]);
    fireEvent.change(screen.getByLabelText('上传左侧人物图片'), { target: { files: [file] } });
    await waitFor(() => expect(saved().bindings[0]?.assetVersion).toBe(3));
    await waitFor(() => expect(screen.getByLabelText('上传商品图片')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('上传商品图片'), { target: { files: [file] } });
    await waitFor(() => expect(saved().product?.assetVersion).toBe(2));
    expect(saved().productDescription).toBe(ready.productDescription);
  });

  it('商品替换未填写声明时不造卖点，取消替换仍保留用户说明', async () => {
    render(
      <Harness
        start={{
          ...ready,
          productDescription: undefined,
          bindings: [
            { roleId: 'actor_a', assetId: 'image-a', assetVersion: 3, name: '甲' },
            { roleId: 'actor_b', assetId: 'image-b', assetVersion: 5, name: '乙' },
          ],
        }}
      />,
    );
    await selectOption('商品', '商品照片');
    await screen.findByText(/替换商品前请填写用途/);
    expect(saved().productDescription).toBeUndefined();
    await waitFor(() => expect(screen.getByLabelText('商品用途与已确认卖点')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('商品用途与已确认卖点'), {
      target: { value: '用户确认可盛水' },
    });
    await waitFor(() => expect(screen.getByLabelText('商品')).toBeEnabled());
    await selectOption('商品', '保留原视频商品（不替换）');
    await waitFor(() => expect(saved().product).toBeUndefined());
    expect(saved().productDescription).toBe('用户确认可盛水');
  });

  it('无效来源时长和不一致分析时长可见，不静默截断或修复', async () => {
    const view = render(
      <Harness start={{ ...initial, source: { ...initial.source, durationSeconds: -4 } }} />,
    );
    await screen.findByText('来源时长必须是有限的正数；不会截断或补造时长。');
    expect(screen.getByLabelText('来源信息')).toHaveTextContent('时长：无效');
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    view.unmount();
    render(<Harness start={{ ...ready, source: { ...ready.source, durationSeconds: 20 } }} />);
    expect(screen.getByText('分析时长与来源视频不一致，不能只使用部分片段')).toBeVisible();
    expect(screen.getByLabelText('来源信息')).toHaveTextContent('时长：20 秒');
    expect(saved().analysis?.template.durationSeconds).toBe(10);
  });

  it('慢保存期间连续键入不禁用或失焦，所有文字均交给父级保存', async () => {
    const gates: ReturnType<typeof deferred<void>>[] = [];
    let persisted: VideoRecreationConfig | undefined;
    const save = vi.fn((next: VideoRecreationConfig) => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise.then(() => {
        persisted = next;
      });
    });
    const user = userEvent.setup({ delay: 1 });
    render(<Harness start={{ ...ready, productDescription: '' }} save={save} />);
    const description = screen.getByLabelText('商品用途与已确认卖点');
    await user.type(description, '仅盛水');
    expect(description).toHaveValue('仅盛水');
    expect(description).toHaveFocus();
    expect(description).toBeEnabled();
    expect(save.mock.calls.map(([next]) => next.productDescription)).toEqual([
      '仅',
      '仅盛',
      '仅盛水',
    ]);
    expect(
      save.mock.calls.every(([next]) => next.source.sourceNodeId === initial.source.sourceNodeId),
    ).toBe(true);
    expect(screen.getByLabelText('分析模型')).toBeDisabled();
    expect(screen.getByLabelText('商品')).toBeDisabled();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    await act(async () => gates[0]!.resolve());
    expect(description).toHaveFocus();
    expect(description).toBeEnabled();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    await act(async () => gates[1]!.resolve());
    expect(screen.getByLabelText('商品')).toBeDisabled();
    await act(async () => gates[2]!.resolve());
    expect(screen.getByLabelText('商品')).toBeEnabled();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled();
    expect(persisted?.productDescription).toBe('仅盛水');
    expect(saved().productDescription).toBe('仅盛水');
    expect(description).toHaveFocus();
  });

  it('较新的保存先完成仍等待全部在途编辑，迟到成功不回滚最新文字', async () => {
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const save = vi.fn(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    const user = userEvent.setup();
    render(<Harness start={{ ...ready, productDescription: '' }} save={save} />);
    const description = screen.getByLabelText('商品用途与已确认卖点');
    await user.type(description, 'AB');
    expect(gates).toHaveLength(2);
    await act(async () => gates[1]!.resolve());
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    expect(screen.getByLabelText('左侧人物')).toBeDisabled();
    expect(description).toBeEnabled();
    await user.type(description, 'C');
    expect(gates).toHaveLength(3);
    await act(async () => gates[0]!.resolve());
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    expect(description).toHaveValue('ABC');
    await act(async () => gates[2]!.resolve());
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled();
    expect(description).toHaveValue('ABC');
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('旧保存成功不能吞掉新文字的保存失败，继续输入并成功保存后才清错', async () => {
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const save = vi.fn(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    const user = userEvent.setup();
    render(<Harness start={{ ...ready, productDescription: '' }} save={save} />);
    const description = screen.getByLabelText('商品用途与已确认卖点');
    await user.type(description, 'AB');
    expect(gates).toHaveLength(2);
    await act(async () => gates[1]!.reject(new Error('最新文字保存失败')));
    expect(screen.getByText('保存配置失败：最新文字保存失败')).toBeVisible();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    await act(async () => gates[0]!.resolve());
    expect(screen.getByText('保存配置失败：最新文字保存失败')).toBeVisible();
    expect(description).toHaveValue('AB');
    expect(description).toHaveFocus();
    await user.type(description, 'C');
    expect(screen.getByText('保存配置失败：最新文字保存失败')).toBeVisible();
    expect(screen.getByRole('button', { name: '分析整条视频' })).toBeDisabled();
    await act(async () => gates[2]!.resolve());
    expect(screen.queryByText('保存配置失败：最新文字保存失败')).not.toBeInTheDocument();
    expect(description).toHaveValue('ABC');
  });

  it('继续输入从父级最新配置合并人物绑定，旧保存完成不覆盖外部编辑', async () => {
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const save = vi.fn(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    const user = userEvent.setup();
    render(<Harness start={{ ...ready, productDescription: '' }} save={save} />);
    const description = screen.getByLabelText('商品用途与已确认卖点');
    await user.type(description, 'A');
    fireEvent.click(screen.getByRole('button', { name: '外部修改用户字段' }));
    await user.type(description, 'B');
    expect(gates).toHaveLength(2);
    expect(saved().productDescription).toBe('请求期间用户更新的用途B');
    expect(saved().bindings[0]?.assetId).toBe('image-b');
    await act(async () => {
      gates[0]!.resolve();
      gates[1]!.resolve();
    });
    expect(saved().productDescription).toBe('请求期间用户更新的用途B');
    expect(saved().bindings[0]?.name).toBe('用户新选照片');
  });
  it('表单保存失败被展示，不吞错误或丢掉用户输入', async () => {
    render(
      <Harness
        start={ready}
        save={async () => {
          throw new Error('画布不可写');
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText('商品用途与已确认卖点'), {
      target: { value: '用户新说明' },
    });
    await screen.findByText('保存配置失败：画布不可写');
    expect(saved().productDescription).toBe('用户新说明');
  });

  it('账户切换或卸载后终止查询，不回填旧账户结果', async () => {
    const gate = deferred<Awaited<ReturnType<typeof fetchVideoRecreation>>>();
    vi.mocked(fetchVideoRecreation).mockReturnValue(gate.promise);
    const save = vi.fn();
    const view = render(
      <Harness start={{ ...initial, request: { ...pending, runId: 'run-a' } }} save={save} />,
    );
    await waitFor(() => expect(fetchVideoRecreation).toHaveBeenCalled());
    const signal = vi.mocked(fetchVideoRecreation).mock.calls[0]![2]?.signal;
    act(() => clearAuthSession());
    await act(async () => gate.resolve({ analysis }));
    expect(signal?.aborted).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '查询原分析任务' })).toBeDisabled();
    view.unmount();
  });

  it.each([408, 409, 429, 503])(
    'HTTP %s 结果未知仍保留同键，不开放换模型或自动重试',
    async (status) => {
      vi.mocked(submitVideoRecreation).mockRejectedValue(
        new VideoRecreationRequestError('服务端结果未知', status),
      );
      render(<Harness start={{ ...initial, request: pending }} />);
      fireEvent.click(screen.getByRole('button', { name: '确认原分析请求' }));
      await screen.findByText('服务端结果未知');
      expect(saved().request).toEqual(pending);
      expect(screen.getByLabelText('分析模型')).toBeDisabled();
      expect(submitVideoRecreation).toHaveBeenCalledTimes(1);
    },
  );

  it('待保存请求期间卸载，保存稍后成功也不能 POST', async () => {
    const gate = deferred<void>();
    const save = vi.fn().mockReturnValue(gate.promise);
    const view = render(<Harness save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => gate.resolve());
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('待保存请求期间切换账户，不把原请求提交到新账户', async () => {
    const gate = deferred<void>();
    render(<Harness save={() => gate.promise} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    act(() => clearAuthSession());
    await act(async () => gate.resolve());
    expect(submitVideoRecreation).not.toHaveBeenCalled();
  });

  it('原运行查询失败可仅重新查询，不清除原请求或创建分析', async () => {
    vi.mocked(fetchVideoRecreation)
      .mockRejectedValueOnce(new Error('状态查询中断'))
      .mockResolvedValue({ analysis });
    render(<Harness start={{ ...initial, request: { ...pending, runId: 'run-a' } }} />);
    await screen.findByText('状态查询中断');
    expect(saved().request?.runId).toBe('run-a');
    fireEvent.click(screen.getByRole('button', { name: '查询原分析任务' }));
    await screen.findByText(analysis.summary!);
    expect(submitVideoRecreation).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(fetchVideoRecreation)
        .mock.calls.slice(0, 2)
        .every((call) => call[2]?.runId === 'run-a'),
    ).toBe(true);
  });

  it('运行身份保存 resolve 前暂停轮询，成功后重载能查原 runId', async () => {
    const gate = deferred<void>();
    vi.mocked(submitVideoRecreation).mockResolvedValue({ ...analysis, status: 'queued' });
    const save = vi.fn().mockResolvedValueOnce(undefined).mockReturnValueOnce(gate.promise);
    const view = render(<Harness save={save} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '分析整条视频' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '分析整条视频' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(saved().request?.runId).toBe('run-a');
    expect(vi.mocked(fetchVideoRecreation).mock.calls.some((call) => call[2]?.runId)).toBe(false);
    const savedRequest = saved();
    await act(async () => gate.resolve());
    view.unmount();
    vi.mocked(fetchVideoRecreation).mockClear().mockResolvedValue({ analysis });
    render(<Harness start={savedRequest} />);
    await screen.findByText(analysis.summary!);
    expect(vi.mocked(fetchVideoRecreation).mock.calls[0]![2]?.runId).toBe('run-a');
    expect(submitVideoRecreation).toHaveBeenCalledTimes(1);
  });

  it('角色上传期间外部换绑定，迟到上传不覆盖用户照片', async () => {
    const gate = deferred<Asset>();
    render(<Harness start={ready} onUploadResource={() => gate.promise} />);
    fireEvent.change(screen.getByLabelText('上传左侧人物图片'), {
      target: { files: [new File(['image'], 'a.png', { type: 'image/png' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: '外部修改用户字段' }));
    await act(async () => gate.resolve(assets[1]!));
    await screen.findByText('图片已上传，但绑定已改变；请手动选择新资源');
    expect(saved().bindings[0]?.assetId).toBe('image-b');
  });
  it('卸载清除轮询计时器，后续不再 GET', async () => {
    vi.mocked(fetchVideoRecreation).mockResolvedValue({
      analysis: { ...analysis, status: 'running' },
    });
    const view = render(
      <Harness start={{ ...initial, request: { ...pending, runId: 'run-a' } }} />,
    );
    await screen.findByText('正在分析整条视频…');
    const count = vi.mocked(fetchVideoRecreation).mock.calls.length;
    vi.useFakeTimers();
    view.unmount();
    await act(async () => vi.advanceTimersByTime(4000));
    expect(fetchVideoRecreation).toHaveBeenCalledTimes(count);
  });
});
