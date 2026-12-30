import { ConfigProvider } from 'antd';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import type { ModelEntry } from './contracts';
import { NodeQuickEditor } from './NodeQuickEditor';

const credA = '11111111-1111-4111-8111-111111111111';
const credB = '22222222-2222-4222-8222-222222222222';

const videoNode = {
  id: 'node_video_1',
  type: 'video',
  position: { x: 0, y: 0 },
  data: {
    label: '镜头 1',
    mediaType: 'video',
    mode: 'generate',
    enabled: true,
    prompt: '测试提示词',
    modelAlias: 'normal-a',
    credentialId: credA,
  },
} as AssetFlowNode;

const sampleModels: ModelEntry[] = [
  {
    id: 'normal-a',
    name: 'normal-a',
    description: '通用视频模型简介',
    mediaTypes: ['video'],
    credentialId: credA,
    group: '灵动分组',
    available: true,
    metrics1h: {
      windowHours: 1,
      requestCount: 42,
      successRate: 95.2,
      avgLatencyMs: 68000,
    },
  },
  {
    id: 'normal-b',
    name: 'normal-b',
    mediaTypes: ['video'],
    credentialId: credB,
    group: '小恐龙分组',
    available: true,
    metrics1h: {
      windowHours: 1,
      requestCount: 8,
      successRate: 62.5,
      avgLatencyMs: 45000,
    },
  },
  {
    id: 'happywan-fixed',
    name: 'happywan-fixed',
    description: 'Wan 系列高稳定生成',
    mediaTypes: ['video'],
    credentialId: credB,
    group: '小恐龙分组',
    available: true,
    recommended: true,
    recommendedOrder: 1,
    metrics1h: {
      windowHours: 1,
      requestCount: 20,
      successRate: 85,
      avgLatencyMs: 52000,
    },
    pricingSummary: {
      billingMode: '按条计费',
      headline: '350 – 1200 积分 / 条',
      compact: '350–1200积分/条',
      tiers: [
        { label: '480p', price: '350 积分 / 条' },
        { label: '720p', price: '550 积分 / 条' },
        { label: '1080p', price: '1200 积分 / 条' },
      ],
      note: '参考视频附加 13 – 31 积分 / 秒',
    },
  },
  {
    id: 'T4-seedance-2.5',
    name: 'T4-seedance-2.5',
    mediaTypes: ['video'],
    credentialId: credA,
    group: '灵动分组',
    available: true,
    recommended: true,
    recommendedOrder: 0,
    pricingSummary: {
      billingMode: '按条计费',
      headline: '680 积分 / 条',
      compact: '680积分/条',
      tiers: [{ label: '720p', price: '680 积分 / 条' }],
    },
  },
];

function renderEditor(
  onModelChange = vi.fn(),
  models: ModelEntry[] = sampleModels,
  onRun = vi.fn(),
) {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <NodeQuickEditor
        node={videoNode}
        models={models}
        assets={[]}
        connectedAssets={[]}
        onPromptChange={vi.fn()}
        onModelChange={onModelChange}
        onParametersChange={vi.fn()}
        onInferenceStrengthChange={vi.fn()}
        onRun={onRun}
        busy={false}
      />
    </ConfigProvider>,
  );
}

afterEach(() => {
  cleanup();
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
});

describe('NodeQuickEditor model search & recommended pinning', () => {
  it('左侧分类列按推荐组与视频系列分组，点击分类加载右侧模型列表', () => {
    renderEditor();
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    expect(popup).not.toBeNull();

    const categoryTabs = within(popup).getAllByRole('tab');
    expect(
      categoryTabs.map((tab) => tab.querySelector('.node-parameter-category-label')?.textContent),
    ).toEqual(['推荐组', '2.5 组', 'Wan 组', '其他视频']);
    // 默认打开当前选中模型所在分类（「其他视频」）
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['normal-a', 'normal-b']);

    // 切换到「推荐组」：按 recommendedOrder 排序展示
    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['T4-seedance-2.5', 'happywan-fixed']);
    expect(within(popup).getAllByText('优先推荐').length).toBeGreaterThanOrEqual(2);

    // 推荐模型同时可在自身系列组（「2.5 组」、「Wan 组」）查看
    fireEvent.click(within(popup).getByRole('tab', { name: /2\.5 组/ }));
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['T4-seedance-2.5']);
    fireEvent.click(within(popup).getByRole('tab', { name: /Wan 组/ }));
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['happywan-fixed']);
  });

  it('右侧子模型展示简介及 New API 近 1 小时请求数、成功率与平均耗时', () => {
    renderEditor();
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    const normalA = within(popup)
      .getByText('normal-a')
      .closest('.node-parameter-option') as HTMLElement;
    expect(within(normalA).getByText('通用视频模型简介')).toBeInTheDocument();
    expect(within(normalA).getByText('1h 42条')).toBeInTheDocument();
    const rateA = within(normalA).getByText('成功率 95.2%');
    expect(rateA).toHaveClass('is-healthy');
    expect(within(normalA).getByText('均耗时 1m8s')).toBeInTheDocument();

    const normalB = within(popup)
      .getByText('normal-b')
      .closest('.node-parameter-option') as HTMLElement;
    expect(within(normalB).getByText('成功率 62.5%')).toHaveClass('is-danger');

    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    const happywan = within(popup)
      .getByText('happywan-fixed')
      .closest('.node-parameter-option') as HTMLElement;
    expect(within(happywan).getByText('Wan 系列高稳定生成')).toBeInTheDocument();
    expect(within(happywan).getByText('成功率 85%')).toHaveClass('is-warn');
  });

  it('点击模型选择后可通过搜索框按名称或分组过滤并直接选中', () => {
    const onModelChange = vi.fn();
    renderEditor(onModelChange);
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    fireEvent.change(searchInput, { target: { value: 'happywan' } });

    const popup = document.querySelector('.node-parameter-options')!;
    const filteredLabels = [
      ...popup.querySelectorAll('.ant-select-item-option-content strong'),
    ].map((el) => el.textContent);
    expect(filteredLabels).toEqual(['happywan-fixed']);

    fireEvent.click(within(popup as HTMLElement).getByText('happywan-fixed'));
    expect(onModelChange).toHaveBeenCalledWith({
      modelAlias: 'happywan-fixed',
      credentialId: credB,
    });
  });

  it('逐字输入时实时按显示名、模型 ID 和分组过滤', async () => {
    const models: ModelEntry[] = [
      {
        id: 'wire-fast-v2',
        name: 'Readable Fast',
        mediaTypes: ['video'],
        credentialId: credB,
        group: 'Video Alpha',
        available: true,
      },
      {
        id: 'another-model',
        name: 'Another Model',
        mediaTypes: ['video'],
        credentialId: credA,
        group: 'Other Group',
        available: true,
      },
    ];
    const user = userEvent.setup();
    renderEditor(vi.fn(), models);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /模型：normal-a/ }));

    const visibleLabels = () => {
      const currentInput = screen.getByRole('textbox', { name: '搜索模型' });
      const currentShell = currentInput.closest('.node-parameter-popup-shell') as HTMLElement;
      return [...currentShell.querySelectorAll('.ant-select-item-option-content strong')].map(
        (element) => element.textContent,
      );
    };

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    await user.type(searchInput, 'Re');
    expect(searchInput).toHaveValue('Re');
    expect(visibleLabels()).toEqual(['Readable Fast']);

    fireEvent.change(searchInput, { target: { value: 'wire-fast-v2' } });
    expect(visibleLabels()).toEqual(['Readable Fast']);
    fireEvent.change(searchInput, { target: { value: 'Video Alpha' } });
    expect(visibleLabels()).toEqual(['Readable Fast']);
  });

  it('按 Enter 选择当前匹配模型的精确凭据绑定，不触发生成', async () => {
    const onModelChange = vi.fn();
    const onRun = vi.fn();
    const models: ModelEntry[] = [
      {
        id: 'wire-fast-v2',
        name: 'Readable Fast',
        mediaTypes: ['video'],
        credentialId: credB,
        group: 'Video Alpha',
        available: true,
      },
    ];
    const user = userEvent.setup();
    renderEditor(onModelChange, models, onRun);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /模型：normal-a/ }));

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    await user.type(searchInput, 'wire-fast-v2');
    expect(
      [...document.querySelectorAll('.ant-select-item-option-content strong')].map(
        (element) => element.textContent,
      ),
    ).toEqual(['Readable Fast']);
    await user.keyboard('{Enter}');

    expect(onModelChange).toHaveBeenCalledWith({ modelAlias: 'wire-fast-v2', credentialId: credB });
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: '搜索模型' })).not.toBeInTheDocument();
  });

  it('两个分组提供同名视频模型时，选择小恐龙分组使用该组凭据且不生成', () => {
    const modelAlias = 'gemini-omni-1.2-flash';
    const videoModel = {
      id: modelAlias,
      name: modelAlias,
      mediaTypes: ['video'],
      contract: 'newapi-video-v1',
      available: true,
    } satisfies ModelEntry & { contract: string };
    const models: ModelEntry[] = [
      { ...videoModel, group: '灵动分组', credentialId: credA },
      { ...videoModel, group: '小恐龙分组', credentialId: credB },
    ];
    const onModelChange = vi.fn();
    const onRun = vi.fn();
    renderEditor(onModelChange, models, onRun);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /模型：normal-a/ }));

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    const popup = within(searchInput.closest('.node-parameter-options') as HTMLElement);
    fireEvent.change(searchInput, { target: { value: modelAlias } });
    expect(popup.getAllByText(modelAlias)).toHaveLength(2);

    const groupSelect = popup.getByRole('combobox', { name: '按分组筛选模型' });
    fireEvent.change(groupSelect, { target: { value: '小恐龙分组' } });
    expect(searchInput).toHaveValue(modelAlias);
    fireEvent.click(popup.getByText(modelAlias));

    expect(onModelChange).toHaveBeenCalledExactlyOnceWith({ modelAlias, credentialId: credB });
    expect(onRun).not.toHaveBeenCalled();
  });

  it('无匹配时 Enter 不选择；IME 组词期间的 Enter 也不选择或关闭', async () => {
    const onModelChange = vi.fn();
    const onRun = vi.fn();
    const user = userEvent.setup();
    renderEditor(onModelChange, sampleModels, onRun);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /模型：normal-a/ }));

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    await user.type(searchInput, 'not-a-model');
    await user.keyboard('{Enter}');
    expect(onModelChange).not.toHaveBeenCalled();
    expect(searchInput).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    fireEvent.compositionStart(searchInput);
    fireEvent.change(searchInput, { target: { value: 'happywan' } });
    fireEvent.keyDown(searchInput, {
      key: 'Enter',
      code: 'Enter',
      keyCode: 229,
      which: 229,
      isComposing: true,
    });

    expect(onModelChange).not.toHaveBeenCalled();
    expect(onRun).not.toHaveBeenCalled();
    expect(searchInput).toBeInTheDocument();
    expect(searchInput).toHaveValue('happywan');

    fireEvent.compositionEnd(searchInput, { data: 'happywan' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: '搜索模型' })).not.toBeInTheDocument();
  });

  it('无匹配模型时展示空态并支持一键清空搜索', () => {
    renderEditor();
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const searchInput = screen.getByRole('textbox', { name: '搜索模型' });
    fireEvent.change(searchInput, { target: { value: '不存在的模型xyz' } });
    expect(screen.getByText('未找到匹配模型')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(searchInput).toHaveValue('');
    expect(screen.getByText('normal-a')).toBeInTheDocument();
    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    expect(within(popup).getByText('T4-seedance-2.5')).toBeInTheDocument();
  });

  it('悬停模型选项时展示右侧价格详情悬浮卡，离开列表或选中后收起', () => {
    renderEditor();
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    expect(within(popup).getByText('3.50–12.00元/条')).toBeInTheDocument();
    expect(within(popup).getByText('6.80元/条')).toBeInTheDocument();
    act(() => useWorkspacePreferences.getState().setCanvasPriceUnit('credits'));
    expect(within(popup).getByText('350–1200积分/条')).toBeInTheDocument();
    expect(within(popup).getByText('680积分/条')).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    const happywanOption = within(popup)
      .getByText('happywan-fixed')
      .closest('.node-parameter-option')!;
    fireEvent.mouseEnter(happywanOption);

    const popover = screen.getByRole('tooltip', { name: 'happywan-fixed 价格详情' });
    expect(within(popover).getByText('按条计费')).toBeInTheDocument();
    expect(within(popover).queryByText(/来源：New API|实际扣费以/)).not.toBeInTheDocument();
    expect(popover.textContent).not.toMatch(/1\s*元\s*=\s*100/);
    expect(within(popover).getByText('350 – 1200 积分 / 条')).toBeInTheDocument();
    expect(within(popover).getByText('480p')).toBeInTheDocument();
    expect(within(popover).getByText('350 积分 / 条')).toBeInTheDocument();
    expect(within(popover).getByText('1080p')).toBeInTheDocument();
    expect(within(popover).getByText('1200 积分 / 条')).toBeInTheDocument();
    expect(within(popover).getByText('参考视频附加 13 – 31 积分 / 秒')).toBeInTheDocument();
    act(() => useWorkspacePreferences.getState().setCanvasPriceUnit('yuan'));
    expect(within(popover).getByText('3.50 – 12.00 元 / 条')).toBeInTheDocument();
    expect(within(popover).getByText('5.50 元 / 条')).toBeInTheDocument();
    expect(within(popover).getByText('参考视频附加 0.13 – 0.31 元 / 秒')).toBeInTheDocument();
    act(() => useWorkspacePreferences.getState().setCanvasPriceUnit('credits'));

    const t4Option = within(popup).getByText('T4-seedance-2.5').closest('.node-parameter-option')!;
    fireEvent.mouseEnter(t4Option);
    const nextPopover = screen.getByRole('tooltip', { name: 'T4-seedance-2.5 价格详情' });
    expect(nextPopover.querySelector('.node-parameter-price-headline')).toHaveTextContent(
      '680 积分 / 条',
    );
    expect(within(nextPopover).getByText('720p')).toBeInTheDocument();

    fireEvent.click(within(popup).getByRole('tab', { name: /其他视频/ }));
    const normalOption = within(popup).getByText('normal-a').closest('.node-parameter-option')!;
    fireEvent.mouseEnter(normalOption);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    const happywanOptionAgain = within(popup)
      .getByText('happywan-fixed')
      .closest('.node-parameter-option')!;
    fireEvent.mouseEnter(happywanOptionAgain);
    expect(screen.getByRole('tooltip', { name: 'happywan-fixed 价格详情' })).toBeInTheDocument();

    const shell = popup.querySelector('.node-parameter-popup-shell')!;
    fireEvent.mouseLeave(shell);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('搜索框旁展示分组筛选 select（默认全部），支持按分组单独筛选并与搜索联动', () => {
    const onModelChange = vi.fn();
    renderEditor(onModelChange);
    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    const groupSelect = within(popup).getByRole('combobox', { name: '按分组筛选模型' });
    expect(groupSelect).toHaveValue('');
    expect([...groupSelect.querySelectorAll('option')].map((option) => option.textContent)).toEqual(
      ['全部', '灵动分组', '小恐龙分组'],
    );

    // 选择「小恐龙分组」：仅展示该分组下的模型（默认停留在当前选中模型分类「其他视频」，切到「推荐组」可见置顶模型）
    fireEvent.change(groupSelect, { target: { value: '小恐龙分组' } });
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['normal-b']);
    fireEvent.click(within(popup).getByRole('tab', { name: /推荐组/ }));
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['happywan-fixed']);

    // 分组筛选 + 关键字搜索联动（搜索模式默认聚合全部结果）
    const searchInput = within(popup).getByRole('textbox', { name: '搜索模型' });
    fireEvent.change(searchInput, { target: { value: 'normal' } });
    expect(
      [...popup.querySelectorAll('.ant-select-item-option-content strong')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['normal-b']);

    fireEvent.change(searchInput, { target: { value: 'not-found' } });
    expect(screen.getByText('未找到匹配模型')).toBeInTheDocument();

    // 切回「全部」与清空搜索恢复全量模型分类
    fireEvent.change(searchInput, { target: { value: '' } });
    fireEvent.change(groupSelect, { target: { value: '' } });
    expect(
      within(popup)
        .getAllByRole('tab')
        .map((tab) => tab.querySelector('.node-parameter-category-label')?.textContent),
    ).toEqual(['推荐组', '2.5 组', 'Wan 组', '其他视频']);

    // 选中后重新打开恢复默认「全部」
    fireEvent.change(groupSelect, { target: { value: '小恐龙分组' } });
    fireEvent.click(within(popup).getByRole('tab', { name: /其他视频/ }));
    fireEvent.click(within(popup).getByText('normal-b'));
    expect(onModelChange).toHaveBeenCalledWith({
      modelAlias: 'normal-b',
      credentialId: credB,
    });
    fireEvent.mouseDown(trigger);
    expect(
      within(document.querySelector('.node-parameter-options') as HTMLElement).getByRole(
        'combobox',
        { name: '按分组筛选模型' },
      ),
    ).toHaveValue('');
  });

  it('模型下拉列表采用左侧分类、右侧单列模型的两列主从布局', () => {
    renderEditor();

    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options-two-col');
    expect(popup).toBeInTheDocument();
    expect(popup?.querySelector('.node-parameter-master-detail-body')).toBeInTheDocument();
    expect(popup?.querySelector('.node-parameter-category-list')).toBeInTheDocument();
    expect(
      popup?.querySelector('.node-parameter-model-pane .node-parameter-two-col'),
    ).toBeInTheDocument();
  });

  it('维护中模型保留可见、展示维护中徽标且禁用选择', () => {
    const models: ModelEntry[] = [
      ...sampleModels,
      {
        id: 'maint-video',
        name: 'maint-video',
        mediaTypes: ['video'],
        credentialId: credA,
        group: '灵动分组',
        available: false,
        unavailableReason: 'model_maintenance',
        maintenance: true,
      },
    ];
    renderEditor(vi.fn(), models);

    const trigger = screen.getByRole('combobox', { name: /模型：normal-a/ });
    fireEvent.mouseDown(trigger);

    const popup = document.querySelector('.node-parameter-options') as HTMLElement;
    const optionEl = within(popup)
      .getByText('maint-video')
      .closest('.ant-select-item-option') as HTMLElement;
    expect(optionEl).toHaveAttribute('aria-disabled', 'true');
    expect(within(optionEl).getAllByText('维护中').length).toBeGreaterThanOrEqual(1);
  });
});
