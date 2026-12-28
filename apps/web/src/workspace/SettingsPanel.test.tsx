import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFetch } from '../auth-client';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import { SettingsPanel } from './SettingsPanel';
import { clearVideoCache } from './video-replay';
import { getDiskVideoCacheStats } from './video-disk-cache';

vi.mock('./video-disk-cache', () => ({ getDiskVideoCacheStats: vi.fn() }));
vi.mock('./video-replay', () => ({ clearVideoCache: vi.fn() }));

const authState = vi.hoisted(() => ({ generation: 1 }));
const modelCatalogState = vi.hoisted(() => ({
  models: [] as Array<{
    id: string;
    name: string;
    mediaTypes: string[];
    credentialId: string;
    group: string;
  }>,
  nextModels: null as null | Array<{
    id: string;
    name: string;
    mediaTypes: string[];
    credentialId: string;
    group: string;
  }>,
  refetch: vi.fn(),
}));

vi.mock('../auth-client', () => ({
  apiFetch: vi.fn(),
  getAuthSessionGeneration: () => authState.generation,
  startNewApiLogin: vi.fn(),
  readAuthSession: () => ({
    user: { id: 'synthetic-admin', role: 'admin', createdAt: '2026-09-26T00:00:00Z' },
  }),
  readStoredAuthSession: () => ({
    user: { id: 'synthetic-admin', role: 'admin', createdAt: '2026-09-26T00:00:00Z' },
  }),
  subscribeAuthSession: () => () => {},
}));
vi.mock('../query/models', async () => {
  const { useState } = await vi.importActual<typeof import('react')>('react');
  return {
    modelCatalogQueryKey: ['model-catalog'],
    useModelCatalogQuery: () => {
      const [data, setData] = useState(modelCatalogState.models);
      return {
        data,
        isError: false,
        refetch: async () => {
          const result = await modelCatalogState.refetch();
          if (!result?.isError && modelCatalogState.nextModels) {
            modelCatalogState.models = modelCatalogState.nextModels;
            setData(modelCatalogState.nextModels);
          }
          return result;
        },
      };
    },
  };
});

const defaultModelCatalog = [
  {
    id: 'same-image',
    name: '同名图片模型',
    mediaTypes: ['image'],
    credentialId: 'group-a',
    group: '分组甲',
  },
  {
    id: 'same-image',
    name: '同名图片模型',
    mediaTypes: ['image'],
    credentialId: 'group-b',
    group: '分组乙',
  },
];

type GroupFixture = {
  group: string;
  credentialId?: string;
  credentialVersion?: number;
  repairable?: boolean;
  repairPending?: boolean;
  status: string;
  error?: string;
  modelCount?: number;
};

type AccountFixture = {
  issuer: string;
  externalUserId: string;
  status: string;
  error?: string;
  groups: GroupFixture[];
  links: { models?: string; account?: string };
};

let accountFixture: AccountFixture;
let syncFixture: AccountFixture | null;
let projectDefaultsFixture: Record<string, unknown>;

beforeEach(() => {
  authState.generation = 1;
  accountFixture = {
    issuer: 'https://newapi.test',
    externalUserId: 'user-1',
    status: 'active',
    groups: [],
    links: {},
  };
  syncFixture = null;
  projectDefaultsFixture = {
    image: { modelAlias: 'same-image', credentialId: 'missing-group' },
  };
  modelCatalogState.models = structuredClone(defaultModelCatalog);
  modelCatalogState.nextModels = null;
  modelCatalogState.refetch.mockReset().mockResolvedValue({ isError: false });
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const target = String(url);
    if (init?.method === 'POST' && target.endsWith('/v1/account/newapi/sync')) {
      return new Response(JSON.stringify({ account: syncFixture ?? accountFixture }));
    }
    if (target.endsWith('/v1/account/newapi')) {
      return new Response(JSON.stringify({ account: accountFixture }));
    }
    if (String(url).endsWith('/v1/admin/generation-concurrency')) {
      const concurrency = init?.method === 'PATCH' ? JSON.parse(String(init.body)).concurrency : 20;
      return new Response(JSON.stringify({ settings: { concurrency, scope: 'queue' } }));
    }
    if (init?.method === 'PATCH')
      return new Response(JSON.stringify({ defaults: JSON.parse(String(init.body)) }));
    if (String(url).endsWith('/v1/settings/ai'))
      return new Response(JSON.stringify({ settings: { defaultModels: {}, timeoutMs: 900000 } }));
    return new Response(
      JSON.stringify({
        defaults: projectDefaultsFixture,
      }),
    );
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  localStorage.clear();
});

/** 使用真实 Ant Design 控件；关闭动画避免把过渡帧当成不可见业务状态。 */
async function renderSettings(presentation: 'dialog' | 'page' = 'page') {
  const onNotice = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <SettingsPanel
          projectId="project-a"
          onClose={vi.fn()}
          onNotice={onNotice}
          presentation={presentation}
        />
      </ConfigProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: 'New API 账号' });
  return { onNotice };
}

describe('SettingsPanel Ant Design 迁移', () => {
  it('只在进入视频缓存时查询本机用量，确认后清理并刷新，不提交账号设置', async () => {
    const user = userEvent.setup();
    const limit = 10 * 1024 ** 3;
    vi.mocked(getDiskVideoCacheStats)
      .mockResolvedValueOnce({ bytes: 128 * 1024 ** 2, limit })
      .mockResolvedValue({ bytes: 0, limit });
    vi.mocked(clearVideoCache).mockResolvedValue(true);
    await renderSettings();
    expect(getDiskVideoCacheStats).not.toHaveBeenCalled();
    await user.click(screen.getByRole('tab', { name: '视频缓存' }));
    expect(await screen.findByText('已使用 128 MB · 当前上限 10 GB')).toBeVisible();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '清理视频缓存' }));
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(clearVideoCache).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '清理视频缓存' }));
    await user.click(screen.getByRole('button', { name: '确认清理' }));
    expect(await screen.findByText('已使用 0 B · 当前上限 10 GB')).toBeVisible();
    expect(clearVideoCache).toHaveBeenCalledOnce();
    expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('存储不可用时说明清理失败并允许重试', async () => {
    const user = userEvent.setup();
    vi.mocked(getDiskVideoCacheStats).mockResolvedValue(undefined);
    vi.mocked(clearVideoCache).mockResolvedValue(false);
    await renderSettings();
    await user.click(screen.getByRole('tab', { name: '视频缓存' }));
    expect(await screen.findByText('当前浏览器无法读取缓存用量。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '清理视频缓存' }));
    await user.click(screen.getByRole('button', { name: '确认清理' }));
    expect(await screen.findByText('清理未完成，请稍后重试。')).toBeVisible();
    expect(screen.getByRole('button', { name: '清理视频缓存' })).toBeEnabled();
  });
  it('生成并发入口使用独立管理员 API，不误保存模型默认值', async () => {
    const user = userEvent.setup();
    const { onNotice } = await renderSettings();
    await user.click(screen.getByRole('tab', { name: '生成并发' }));
    const input = await screen.findByRole('spinbutton', { name: '同时生成上限' });
    expect(input).toHaveValue(20);
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '32' } });
    await user.click(screen.getByRole('button', { name: '保存并发' }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' })),
    );
    const writes = vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
    expect(writes).toHaveLength(1);
    expect(String(writes[0]![0])).toContain('/v1/admin/generation-concurrency');
    expect(JSON.parse(String(writes[0]![1]?.body))).toEqual({ concurrency: 32 });
  });
  it('失效分组保持提示，明确选择同名模型的另一组后只保存该身份', async () => {
    const user = userEvent.setup();
    const { onNotice } = await renderSettings();
    await user.click(screen.getByRole('tab', { name: '节点默认' }));
    expect(screen.getByText(/原选择 same-image 已失效/)).toBeVisible();
    const input = screen.getByRole('combobox', { name: '图片' });
    expect(input.closest('.ant-select')).toHaveTextContent('未选择');
    await user.click(input);
    expect(screen.getAllByRole('option')).toHaveLength(3);
    await user.click(screen.getByRole('option', { name: '同名图片模型 · 分组乙' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith({ kind: 'success', message: '模型默认值已保存' }),
    );
    const call = vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'PATCH')!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      image: { modelAlias: 'same-image', credentialId: 'group-b' },
    });
  });

  it('短枚举保留全部主题、背景和来源图选择，切换即时写入偏好', async () => {
    const user = userEvent.setup();
    await renderSettings();
    await user.click(screen.getByRole('tab', { name: '画布外观' }));
    await user.click(screen.getByRole('combobox', { name: '主题' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      '护眼',
      '明亮',
      '深色',
      '灰色',
      '暖白',
      '高对比',
    ]);
    await user.click(screen.getByRole('option', { name: '深色' }));
    expect(useWorkspacePreferences.getState().canvasTheme).toBe('dark');
    await user.click(screen.getByRole('combobox', { name: '画布背景' }));
    expect(screen.getAllByRole('option')).toHaveLength(4);
    await user.click(screen.getByRole('option', { name: '空白' }));
    expect(useWorkspacePreferences.getState().canvasBackground).toBe('blank');
    expect(useWorkspacePreferences.getState().nodeCorners).toBe('rounded');
    await user.click(screen.getByRole('combobox', { name: '节点形状' }));
    await user.click(screen.getByRole('option', { name: '直角' }));
    expect(useWorkspacePreferences.getState().nodeCorners).toBe('square');
    await user.click(screen.getByRole('combobox', { name: '节点形状' }));
    await user.click(screen.getByRole('option', { name: '圆角' }));
    expect(useWorkspacePreferences.getState().nodeCorners).toBe('rounded');
    await user.click(screen.getByRole('combobox', { name: '图片修改来源图' }));
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.click(screen.getByRole('option', { name: '隐藏' }));
    expect(useWorkspacePreferences.getState().showImageEditSourceCard).toBe(false);
  });

  it('画布外观可切换新增节点自动聚焦，默认开启', async () => {
    const user = userEvent.setup();
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(true);
    await renderSettings();
    await user.click(screen.getByRole('tab', { name: '画布外观' }));
    await user.click(screen.getByRole('combobox', { name: '新增节点自动聚焦' }));
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.click(screen.getByRole('option', { name: '保持视口' }));
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(false);
    await user.click(screen.getByRole('combobox', { name: '新增节点自动聚焦' }));
    await user.click(screen.getByRole('option', { name: '自动聚焦' }));
    expect(useWorkspacePreferences.getState().autoFocusNewNodes).toBe(true);
  });

  it('生成数量保留原生数字输入语义，非法草稿不会覆盖已保存数量', async () => {
    const user = userEvent.setup();
    await renderSettings();
    await user.click(screen.getByRole('tab', { name: '节点默认' }));
    const count = screen.getByRole('spinbutton', { name: '新节点默认生成数量' });
    fireEvent.change(count, { target: { value: '3' } });
    expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(3);
    fireEvent.change(count, { target: { value: '0' } });
    expect(count).toHaveValue(0);
    expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(3);
  });

  it('模态 Select 的全部可访问选项挂载在最近的 dialog 内', async () => {
    const user = userEvent.setup();
    await renderSettings('dialog');
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('tab', { name: '画布外观' }));
    await user.click(within(dialog).getByRole('combobox', { name: '主题' }));
    expect(within(dialog).getAllByRole('option')).toHaveLength(6);
    await waitFor(() => expect(within(dialog).getByRole('option', { name: '灰色' })).toBeVisible());
    expect(screen.getByRole('listbox').closest('[role="dialog"]')).toBe(dialog);
  });

  it('手动同步直接接收服务端自动修复后的 active 分组，不发起浏览器 repair POST', async () => {
    const user = userEvent.setup();
    accountFixture.groups = [
      {
        group: '分组甲',
        credentialId: 'credential-a',
        credentialVersion: 3,
        repairable: true,
        repairPending: false,
        status: 'missing',
        error: '分组 Key 已删除',
        modelCount: 0,
      },
    ];
    syncFixture = {
      ...accountFixture,
      groups: [
        {
          group: '分组甲',
          credentialId: 'credential-a',
          credentialVersion: 4,
          repairable: false,
          repairPending: false,
          status: 'active',
          modelCount: 2,
        },
      ],
    };
    const { onNotice } = await renderSettings();
    await user.click(screen.getByRole('button', { name: '同步分组与模型' }));
    await waitFor(() => expect(screen.getByText('active')).toBeVisible());
    expect(onNotice).toHaveBeenCalledWith({
      kind: 'success',
      message: 'New API 分组已自动恢复，模型已同步',
    });
    expect(
      vi
        .mocked(apiFetch)
        .mock.calls.filter(
          ([url, init]) => init?.method === 'POST' && String(url).includes('/groups/'),
        ),
    ).toHaveLength(0);
  });

  it('同步后清除已撤销分组并刷新模型目录，旧默认不会切换到其它付费分组', async () => {
    const user = userEvent.setup();
    accountFixture.groups = [
      {
        group: '已撤销组',
        credentialId: 'group-a',
        credentialVersion: 1,
        status: 'active',
        modelCount: 1,
      },
      {
        group: '保留组',
        credentialId: 'group-b',
        credentialVersion: 2,
        status: 'active',
        modelCount: 1,
      },
    ];
    projectDefaultsFixture = {
      image: { modelAlias: 'same-image', credentialId: 'group-a' },
    };
    syncFixture = {
      ...accountFixture,
      groups: [
        {
          group: '保留组',
          credentialId: 'group-b',
          credentialVersion: 3,
          status: 'active',
          modelCount: 1,
        },
        {
          group: '更新组',
          credentialId: 'group-c',
          credentialVersion: 1,
          status: 'active',
          modelCount: 1,
        },
      ],
    };
    modelCatalogState.models = [
      {
        id: 'same-image',
        name: '同名图片模型',
        mediaTypes: ['image'],
        credentialId: 'group-a',
        group: '已撤销组',
      },
      {
        id: 'same-image',
        name: '同名图片模型',
        mediaTypes: ['image'],
        credentialId: 'group-b',
        group: '保留组',
      },
    ];
    modelCatalogState.nextModels = [
      {
        id: 'same-image',
        name: '同名图片模型',
        mediaTypes: ['image'],
        credentialId: 'group-b',
        group: '保留组',
      },
      {
        id: 'updated-image',
        name: '更新图片模型',
        mediaTypes: ['image'],
        credentialId: 'group-c',
        group: '更新组',
      },
    ];

    await renderSettings();
    expect(screen.getByRole('cell', { name: '已撤销组' })).toBeVisible();
    expect(screen.getByRole('cell', { name: '保留组' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '同步分组与模型' }));
    await waitFor(() => expect(screen.queryByRole('cell', { name: '已撤销组' })).toBeNull());
    expect(screen.getByRole('cell', { name: '保留组' })).toBeVisible();
    expect(screen.getByRole('cell', { name: '更新组' })).toBeVisible();
    expect(modelCatalogState.refetch).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: '节点默认' }));
    expect(screen.getByText(/原选择 same-image 已失效/)).toBeVisible();
    const input = screen.getByRole('combobox', { name: '图片' });
    expect(input.closest('.ant-select')).toHaveTextContent('未选择');
    await user.click(input);
    expect(screen.queryByRole('option', { name: '同名图片模型 · 已撤销组' })).toBeNull();
    expect(screen.getByRole('option', { name: '同名图片模型 · 保留组' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.getByRole('option', { name: '更新图片模型 · 更新组' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
  });

  it('同步后全部分组被清除时展示空态并清空模型目录', async () => {
    const user = userEvent.setup();
    accountFixture.groups = [
      {
        group: '最后一个旧组',
        credentialId: 'group-a',
        status: 'active',
        modelCount: 1,
      },
    ];
    projectDefaultsFixture = {
      image: { modelAlias: 'same-image', credentialId: 'group-a' },
    };
    syncFixture = { ...accountFixture, groups: [] };
    modelCatalogState.models = [structuredClone(defaultModelCatalog[0]!)];
    modelCatalogState.nextModels = [];

    await renderSettings();
    expect(screen.getByRole('cell', { name: '最后一个旧组' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '同步分组与模型' }));

    expect(await screen.findByText('当前没有可用分组。')).toBeVisible();
    expect(screen.queryByRole('cell', { name: '最后一个旧组' })).toBeNull();
    expect(modelCatalogState.refetch).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('tab', { name: '节点默认' }));
    expect(screen.getByText(/原选择 same-image 已失效/)).toBeVisible();
    await user.click(screen.getByRole('combobox', { name: '图片' }));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: '未选择' })).toHaveAttribute('aria-selected', 'true');
  });

  it('同步请求失败时保留同步前分组和模型目录', async () => {
    const user = userEvent.setup();
    accountFixture.groups = [
      {
        group: '暂时保留组',
        credentialId: 'group-a',
        status: 'active',
        modelCount: 1,
      },
    ];
    const baseImplementation = vi.mocked(apiFetch).getMockImplementation();
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/v1/account/newapi/sync')) {
        return new Response(JSON.stringify({ error: 'New API 暂时不可用' }), { status: 503 });
      }
      return baseImplementation!(url, init);
    });

    const { onNotice } = await renderSettings();
    await user.click(screen.getByRole('button', { name: '同步分组与模型' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('New API 暂时不可用');
    expect(screen.getByRole('cell', { name: '暂时保留组' })).toBeVisible();
    expect(modelCatalogState.refetch).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith({ kind: 'error', message: 'New API 暂时不可用' });
  });

  it('自动修复失败时仅展示同步错误，迟到旧认证响应不覆盖当前面板', async () => {
    const user = userEvent.setup();
    const initial = {
      ...accountFixture,
      groups: [
        {
          group: '分组甲',
          status: 'missing',
          error: '分组 Key 恢复失败，请稍后同步',
          repairable: false,
        },
      ],
    };
    syncFixture = initial;
    const pendingSync = new Promise<Response>(() => undefined);
    const baseImplementation = vi.mocked(apiFetch).getMockImplementation();
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v1/account/newapi/sync')) return pendingSync;
      return baseImplementation!(url, init);
    });
    const { onNotice } = await renderSettings();
    await user.click(screen.getByRole('button', { name: '同步分组与模型' }));
    authState.generation = 2;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onNotice).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }));
    expect(screen.queryByText('分组 Key 恢复失败，请稍后同步')).not.toBeInTheDocument();
  });
});
