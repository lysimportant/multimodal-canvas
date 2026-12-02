import { ConfigProvider } from 'antd';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import { NodeQuickEditor, type NodeQuickEditorProps } from './NodeQuickEditor';

const credentialId = '11111111-1111-4111-8111-111111111111';
const modelAlias = 'ordinary-text-model';
const presets = [
  ['low', '轻度'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['max', '最高'],
] as const;

/** 合成节点只用于本地控件交互，不绑定真实画布、资源或 Provider。 */
function makeNode(data: Partial<AssetFlowNode['data']> = {}): AssetFlowNode {
  return {
    id: 'synthetic-reasoning-presets',
    type: data.mediaType ?? 'text',
    position: { x: 0, y: 0 },
    data: {
      label: '合成推理预设',
      mediaType: 'text',
      mode: 'generate',
      enabled: true,
      prompt: '合成内容',
      modelAlias,
      credentialId,
      ...data,
    },
  } as AssetFlowNode;
}

function makeModel(capabilities?: Record<string, unknown>): NodeQuickEditorProps['models'][number] {
  return {
    id: modelAlias,
    name: '普通文字模型',
    mediaTypes: ['text'],
    credentialId,
    group: '合成测试分组',
    ...(capabilities && { capabilities }),
  };
}

function makeProps(overrides: Partial<NodeQuickEditorProps> = {}): NodeQuickEditorProps {
  return {
    node: makeNode(),
    models: [],
    busy: false,
    onPromptChange: vi.fn(),
    onModelChange: vi.fn(),
    onInferenceStrengthChange: vi.fn(),
    onParametersChange: vi.fn(),
    onRun: vi.fn(),
    ...overrides,
  };
}

/** 仅禁动画，保留真实 Select、portal 和可访问名称。 */
function renderEditor(props: NodeQuickEditorProps) {
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <NodeQuickEditor {...props} />
    </ConfigProvider>,
  );
  const parameters = screen.queryByRole('button', { name: '媒体参数' });
  if (parameters?.getAttribute('aria-expanded') === 'false') fireEvent.click(parameters);
}

async function openInferenceMenu(user: ReturnType<typeof userEvent.setup>) {
  const group = screen.getByText('推理强度').parentElement!;
  const trigger = within(group).getByRole('combobox');
  await user.click(trigger);
  const listbox = document.getElementById(trigger.getAttribute('aria-controls')!);
  expect(listbox).not.toBeNull();
  await waitFor(() => expect(listbox).toBeVisible());
  return within(listbox!);
}

function expectNoChanges(props: NodeQuickEditorProps) {
  expect(props.onInferenceStrengthChange).not.toHaveBeenCalled();
  expect(props.onParametersChange).not.toHaveBeenCalled();
  expect(props.onModelChange).not.toHaveBeenCalled();
  expect(props.onRun).not.toHaveBeenCalled();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Text 节点的手工推理请求预设', () => {
  const catalogs: { name: string; models: NodeQuickEditorProps['models'] }[] = [
    { name: '没有模型目录', models: [] },
    { name: '普通非 GPT-5.6 模型未声明推理能力', models: [makeModel()] },
    { name: '目录只声明 low', models: [makeModel({ reasoning_effort: ['low'] })] },
    { name: '目录声明空列表', models: [makeModel({ reasoning_effort: [] })] },
  ];

  it.each(catalogs)('$name时显示四个英文预设，打开菜单不保存', async ({ models }) => {
    const user = userEvent.setup();
    const props = makeProps({ models });
    const originalNode = structuredClone(props.node);
    const originalModels = structuredClone(models);
    renderEditor(props);

    expect(screen.getByRole('combobox', { name: '推理强度：未设置' })).toBeVisible();
    expectNoChanges(props);

    const menu = await openInferenceMenu(user);
    for (const [value, label] of presets) {
      const option = menu.getByRole('option', { name: label });
      expect(option).toBeVisible();
      expect(within(option).getByText(value, { exact: true })).toBeVisible();
    }

    // 这些是可手工提交的预设，不能补造成模型目录声明的能力。
    expect(menu.queryByRole('option', { name: '中' })).not.toBeInTheDocument();
    expect(menu.queryByRole('option', { name: 'Ultra' })).not.toBeInTheDocument();
    expect(props.models).toEqual(originalModels);
    expect(props.node).toEqual(originalNode);
    expectNoChanges(props);
  });

  it.each(presets)('手工选择 %s 时仅回调原始请求值', async (value, label) => {
    const user = userEvent.setup();
    const props = makeProps({ models: [makeModel({ reasoning_effort: ['low'] })] });
    renderEditor(props);
    const menu = await openInferenceMenu(user);
    expectNoChanges(props);

    await user.click(menu.getByRole('option', { name: label }));

    expect(props.onInferenceStrengthChange).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onInferenceStrengthChange).mock.calls[0]?.[0]).toBe(value);
    expect(props.onParametersChange).not.toHaveBeenCalled();
    expect(props.onModelChange).not.toHaveBeenCalled();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it.each([
    ['medium', '中'],
    ['ultra', 'Ultra'],
  ])('保留目录额外声明的 %s 及其原始回调值', async (value, label) => {
    const user = userEvent.setup();
    const props = makeProps({
      models: [makeModel({ reasoning_effort: ['medium', 'ultra'] })],
    });
    renderEditor(props);
    const menu = await openInferenceMenu(user);
    for (const [, presetLabel] of presets) {
      expect(menu.getByRole('option', { name: presetLabel })).toBeVisible();
    }
    expect(menu.getByRole('option', { name: '中' })).toBeVisible();
    expect(menu.getByRole('option', { name: 'Ultra' })).toBeVisible();
    expectNoChanges(props);

    await user.click(menu.getByRole('option', { name: label }));

    expect(props.onInferenceStrengthChange).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onInferenceStrengthChange).mock.calls[0]?.[0]).toBe(value);
  });

  it.each([
    { inferenceStrength: 'custom-effort' },
    { parameters: { reasoning_effort: 'custom-effort' } },
  ])('保留已保存的自定义值，不用预设覆盖历史配置 %j', async (data) => {
    const user = userEvent.setup();
    const props = makeProps({ node: makeNode(data), models: [makeModel()] });
    const originalNode = structuredClone(props.node);
    renderEditor(props);

    expect(screen.getByRole('combobox', { name: '推理强度：custom-effort' })).toBeVisible();
    const menu = await openInferenceMenu(user);
    const saved = menu.getByRole('option', { name: /^custom-effort(?:\s|$)/, selected: true });
    expect(saved).toBeVisible();
    expectNoChanges(props);
    expect(props.node).toEqual(originalNode);

    await user.click(saved);

    expect(props.onInferenceStrengthChange).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onInferenceStrengthChange).mock.calls[0]?.[0]).toBe('custom-effort');
    expect(props.onParametersChange).not.toHaveBeenCalled();
  });

  it.each(['image', 'audio', 'video'] as const)('%s 节点不增加推理编辑入口', (mediaType) => {
    const props = makeProps({
      node: makeNode({ mediaType, inferenceStrength: 'custom-effort' }),
      models: [
        {
          ...makeModel({ reasoning_effort: ['low', 'high', 'xhigh', 'max'] }),
          mediaTypes: [mediaType],
        },
      ],
    });
    renderEditor(props);

    expect(screen.queryByText('推理强度')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /^推理强度：/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '自定义推理强度' })).not.toBeInTheDocument();
    expectNoChanges(props);
    expect(props.node.data.inferenceStrength).toBe('custom-effort');
  });
});
