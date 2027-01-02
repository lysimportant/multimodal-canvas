import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasNodeToolbar } from './CanvasNodeToolbar';

afterEach(cleanup);

describe('CanvasNodeToolbar', () => {
  it('媒体创建按钮保留媒体类型契约和原生 button 语义', async () => {
    const onAddGenerateNode = vi.fn();
    render(<CanvasNodeToolbar onAddGenerateNode={onAddGenerateNode} />);
    for (const [mediaType, label] of [
      ['text', '文字'],
      ['image', '图片'],
      ['audio', '音频'],
      ['video', '视频'],
    ]) {
      const button = screen.getByRole('button', { name: `新建${label}生成节点` });
      expect(button).toHaveAttribute('type', 'button');
      expect(button).toHaveClass('ant-btn');
      await userEvent.click(button);
      expect(onAddGenerateNode).toHaveBeenLastCalledWith(mediaType);
    }
    expect(onAddGenerateNode).toHaveBeenCalledTimes(4);
  });

  it('桌面胶囊不显示鼠标/手掌和短视频复刻，保留上传、分组与整理', async () => {
    render(
      <CanvasNodeToolbar
        onAddGenerateNode={vi.fn()}
        onRequestUpload={vi.fn()}
        onCreateGroup={vi.fn()}
        onArrangeNodes={vi.fn()}
      />,
    );
    expect(
      screen.queryByRole('button', { name: /鼠标选择模式|平移与框选|取消框选|短视频复刻/ }),
    ).not.toBeInTheDocument();
    const create = screen.getByRole('group', { name: '创建节点' });
    const upload = screen.getByRole('button', { name: '上传资产' });
    const trigger = screen.getByRole('button', { name: '节点工具' });
    expect(within(create).getAllByRole('button')).toHaveLength(4);
    expect(create).not.toContainElement(upload);
    expect(upload).toBeEnabled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('button')).toHaveLength(6);
    expect(screen.queryByRole('group', { name: '节点组' })).not.toBeInTheDocument();
    await userEvent.hover(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByRole('dialog', { name: '节点工具' });
    const actions = within(panel).getAllByRole('button');
    const [group, arrange] = actions;
    expect(actions).toHaveLength(2);
    expect(group).toHaveAccessibleName('新建分组');
    expect(group).toBeEnabled();
    expect(arrange).toHaveAccessibleName('整理画布节点');
    expect(arrange).toBeEnabled();
    expect(within(panel).queryByRole('button', { name: '上传资产' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传资产' })).toBe(upload);
  });

  it('悬停不抢焦点，跨间隔移入浮层保持展开，离开整个区域收起', async () => {
    const user = userEvent.setup();
    render(<CanvasNodeToolbar onAddGenerateNode={vi.fn()} onCreateGroup={vi.fn()} />);
    const media = screen.getByRole('button', { name: '新建文字生成节点' });
    media.focus();
    const trigger = screen.getByRole('button', { name: '节点工具' });
    await user.hover(trigger);
    expect(media).toHaveFocus();
    const group = screen.getByRole('button', { name: '新建分组' });
    await user.unhover(trigger);
    await user.hover(group);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.unhover(group);
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.queryByRole('dialog', { name: '节点工具' })).not.toBeInTheDocument();
  });

  it('清空子菜单留在节点工具内，选择后仅执行对应动作并收起', async () => {
    const user = userEvent.setup();
    const clear = vi.fn();
    const empty = vi.fn();
    render(
      <CanvasNodeToolbar
        onAddGenerateNode={vi.fn()}
        onClearCanvas={clear}
        onClearEmptyNodes={empty}
        clearCounts={{ nodes: 2, edges: 0, groups: 0, emptyNodes: 1, emptyNodeEdges: 0 }}
      />,
    );
    const trigger = screen.getByRole('button', { name: '节点工具' });
    await user.hover(trigger);
    const panel = screen.getByRole('dialog', { name: '节点工具' });
    await user.hover(within(panel).getByRole('button', { name: '清空' }));
    const item = await within(panel).findByRole('menuitem', { name: /^清空空节点/ });
    await user.hover(item);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(clear).not.toHaveBeenCalled();
    await user.click(item);
    expect(empty).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('触屏点击切换，外部点击收起且不触发节点动作', async () => {
    const upload = vi.fn();
    render(
      <CanvasNodeToolbar
        onAddGenerateNode={vi.fn()}
        onRequestUpload={upload}
        onCreateGroup={vi.fn()}
      />,
    );
    const trigger = screen.getByRole('button', { name: '节点工具' });
    const tap = () => {
      fireEvent.pointerDown(trigger, { pointerType: 'touch' });
      fireEvent.pointerUp(trigger, { pointerType: 'touch' });
      fireEvent.click(trigger, { detail: 1 });
    };
    tap();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    tap();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    tap();
    await userEvent.click(document.body);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(upload).not.toHaveBeenCalled();
  });

  it('键盘跳过禁用动作，Escape 返回触发器，Tab 离开时收起', async () => {
    const user = userEvent.setup();
    render(
      <CanvasNodeToolbar
        onAddGenerateNode={vi.fn()}
        onArrangeNodes={vi.fn()}
        canArrangeNodes={false}
        onUndoCanvas={vi.fn()}
      />,
    );
    const trigger = screen.getByRole('button', { name: '节点工具' });
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: '画布撤销' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard(' ');
    await user.tab();
    expect(screen.queryByRole('button', { name: '搜索' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('新建分组只触发一次，不创建普通媒体节点或把事件传给画布', async () => {
    const user = userEvent.setup();
    const onCreateGroup = vi.fn();
    const onAddGenerateNode = vi.fn();
    const parentClick = vi.fn();
    const parentPointerDown = vi.fn();
    render(
      <div onClick={parentClick} onPointerDown={parentPointerDown}>
        <CanvasNodeToolbar onAddGenerateNode={onAddGenerateNode} onCreateGroup={onCreateGroup} />
      </div>,
    );
    await user.click(screen.getByRole('button', { name: '节点工具' }));
    const button = screen.getByRole('button', { name: '新建分组' });
    fireEvent.pointerDown(button);
    await user.click(button);
    expect(onCreateGroup).toHaveBeenCalledExactlyOnceWith();
    expect(onAddGenerateNode).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentPointerDown).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'Enter', key: '{Enter}' },
    { label: 'Space', key: ' ' },
  ])('可依次用 Tab 聚焦四个媒体入口、上传和节点工具，并用 $label 新建分组', async ({ key }) => {
    const user = userEvent.setup();
    const onCreateGroup = vi.fn();
    const onAddGenerateNode = vi.fn();
    const onRequestUpload = vi.fn();
    const parentClick = vi.fn();
    render(
      <div onClick={parentClick}>
        <CanvasNodeToolbar
          onAddGenerateNode={onAddGenerateNode}
          onRequestUpload={onRequestUpload}
          onCreateGroup={onCreateGroup}
        />
      </div>,
    );
    for (const name of [
      '新建文字生成节点',
      '新建图片生成节点',
      '新建音频生成节点',
      '新建视频生成节点',
      '上传资产',
      '节点工具',
    ]) {
      await user.tab();
      expect(screen.getByRole('button', { name })).toHaveFocus();
    }
    expect(onCreateGroup).not.toHaveBeenCalled();
    await user.keyboard(key);
    expect(screen.getByRole('button', { name: '新建分组' })).toHaveFocus();
    await user.keyboard(key);
    expect(screen.queryByRole('dialog', { name: '节点工具' })).not.toBeInTheDocument();
    expect(onCreateGroup).toHaveBeenCalledExactlyOnceWith();
    expect(onAddGenerateNode).not.toHaveBeenCalled();
    expect(onRequestUpload).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('胶囊工具保留 hover/focus 名称提示', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\s+/g, ' ');
    expect(css).toMatch(/\.canvas-node-tool::after \{[^}]*content: attr\(aria-label\);/);
    expect(css).toMatch(/\.canvas-node-tool:hover::after,[^{]*\{[^}]*opacity: 1;/);
    expect(css).toMatch(/\.canvas-node-tool:focus-visible::after \{[^}]*opacity: 1;/);
  });

  it('系统按钮不把点击或指针按下传给画布，禁用撤销不会执行', async () => {
    const parentClick = vi.fn();
    const parentPointerDown = vi.fn();
    const onRequestUpload = vi.fn();
    const onUndoCanvas = vi.fn();
    const onFitView = vi.fn();
    render(
      <div onClick={parentClick} onPointerDown={parentPointerDown}>
        <CanvasNodeToolbar
          onAddGenerateNode={vi.fn()}
          onRequestUpload={onRequestUpload}
          onUndoCanvas={onUndoCanvas}
          canUndo={false}
          onFitView={onFitView}
        />
      </div>,
    );
    const trigger = screen.getByRole('button', { name: '节点工具' });
    const upload = screen.getByRole('button', { name: '上传资产' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.pointerDown(upload);
    await userEvent.click(upload);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(screen.getByRole('button', { name: '自动适配缩放' }));
    await userEvent.click(trigger);
    const undo = screen.getByRole('button', { name: '画布撤销' });
    expect(undo).toBeDisabled();
    await userEvent.click(undo);
    expect(onUndoCanvas).not.toHaveBeenCalled();
    expect(onRequestUpload).toHaveBeenCalledOnce();
    expect(onFitView).toHaveBeenCalledOnce();
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentPointerDown).not.toHaveBeenCalled();
  });

  it('CSS 保证节点被拖到底部时不盖住胶囊，胶囊仍低于快速编辑器浮层', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\s+/g, ' ');
    // React Flow 根元素的层叠上下文已被解除，节点视口与胶囊同处一个上下文，
    // 因此两者的 z-index 可以直接比较。
    const capsuleLevel = Number(css.match(/\.canvas-node-tools \{[^}]*z-index: (\d+);/)?.[1]);
    const nodeLevel = Number(
      css.match(/\.canvas-area \.react-flow__viewport \{[^}]*z-index: (\d+);/)?.[1],
    );
    const quickEditorLevel = Number(
      css.match(/\.quick-editor-overlay \{[^}]*z-index: (\d+);/)?.[1],
    );
    expect(capsuleLevel).toBeGreaterThan(nodeLevel);
    expect(capsuleLevel).toBeLessThan(quickEditorLevel);
  });

  it('搜索入口已移至左侧工具栏，底部工具不重复显示', () => {
    const onOpenSkillWorkbench = vi.fn();
    render(
      <CanvasNodeToolbar
        onAddGenerateNode={vi.fn()}
        onOpenSkillWorkbench={onOpenSkillWorkbench}
        canvasTheme="dark"
        onThemeChange={vi.fn()}
        canvasBackground="dots"
        onBackgroundChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole('group', { name: '节点组' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '技能工作台' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /外观/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '搜索' })).not.toBeInTheDocument();
  });

  it('底部胶囊采用紧凑高度，四个新建节点按钮去除彩色底色并跟随主题', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\s+/g, ' ');
    expect(css).toMatch(/\.canvas-node-tools \{[^}]*padding: 4px 10px;/);
    expect(css).toMatch(/\.canvas-node-tool \{[^}]*height: 34px;[^}]*width: 34px;/);
    expect(css).toMatch(
      /\.canvas-node-tools \.canvas-node-tool:is\(\s*\.media-icon-text,\s*\.media-icon-image,\s*\.media-icon-audio,\s*\.media-icon-video\s*\) \{[^}]*background: transparent;[^}]*color: var\(--mc-text/,
    );
    expect(css).toMatch(
      /\.canvas-node-tools \.canvas-node-tool:is\(\s*\.media-icon-text,\s*\.media-icon-image,\s*\.media-icon-audio,\s*\.media-icon-video\s*\):is\(:hover, :focus-visible\) \{[^}]*background: var\(--mc-accent-soft/,
    );
  });
});
