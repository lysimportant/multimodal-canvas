import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantTurnNav } from './AssistantTurnNav';
import type { AssistantMessageRecord } from './assistant-storage';

function message(id: string, role: AssistantMessageRecord['role'], content: string) {
  return {
    id,
    role,
    content,
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    requestIds: [],
    runIds: [],
    toolTraces: [],
    nodeCitations: [],
    usages: [],
  } satisfies AssistantMessageRecord;
}

const messages = [
  message('first', 'user', '检查第一段'),
  message('reply-first', 'assistant', '这是第一段的汇报'),
  message('second', 'user', '标记\nCamera 方向'),
  message('reply-second', 'assistant', '相机 Camera 的汇报'),
  message('third', 'user', '调整最终段落'),
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AssistantTurnNav', () => {
  it('hides when the conversation has no questions', () => {
    const props = {
      onJump: vi.fn(),
      collapsed: false,
      onToggleAll: vi.fn(),
    };
    render(<AssistantTurnNav {...props} messages={[message('reply', 'assistant', '汇报')]} />);
    expect(screen.queryByRole('navigation', { name: '提问锚点' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '收起全部汇报' })).not.toBeInTheDocument();
  });

  it('renders one compact dot per user question and jumps to the selected question', () => {
    const onJump = vi.fn();
    render(
      <AssistantTurnNav
        messages={messages}
        currentId="second"
        onJump={onJump}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    const navigation = screen.getByRole('navigation', { name: '提问锚点' });
    const anchors = within(navigation).getAllByRole('button');
    expect(anchors).toHaveLength(3);
    expect(anchors[0]).toHaveAccessibleName('第 1 问：检查第一段');
    expect(anchors[0]).not.toHaveAttribute('title');
    expect(anchors[1]).toHaveAccessibleName('第 2 问：标记 Camera 方向');
    expect(anchors[1]).toHaveAttribute('aria-current', 'location');
    expect(anchors[2]).not.toHaveAttribute('aria-current');

    fireEvent.click(anchors[0]);
    fireEvent.click(anchors[2]);
    expect(onJump.mock.calls).toEqual([['first'], ['third']]);
  });

  it('does not render per-question collapse arrows', () => {
    render(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    expect(document.querySelectorAll('.assistant-turn-collapse-question')).toHaveLength(0);
    expect(
      within(screen.getByRole('navigation', { name: '\u63d0\u95ee\u951a\u70b9' })).getAllByRole(
        'button',
      ),
    ).toHaveLength(3);
  });

  it('renders a collapsible canvas sidebar rail', () => {
    const onToggleRail = vi.fn();
    const { rerender } = render(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
        variant="canvas-sidebar"
        onToggleRail={onToggleRail}
      />,
    );

    const toggle = screen.getByRole('button', { name: '收起对话锚点' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('navigation', { name: '提问锚点' })).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(onToggleRail).toHaveBeenCalledOnce();

    rerender(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
        variant="canvas-sidebar"
        railCollapsed
        onToggleRail={onToggleRail}
      />,
    );
    expect(screen.getByRole('button', { name: '展开对话锚点' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByRole('navigation', { name: '提问锚点' })).not.toBeInTheDocument();
  });

  it('follows the latest question when the active id is not a user message', () => {
    render(
      <AssistantTurnNav
        messages={messages}
        currentId="reply-first"
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '第 3 问：调整最终段落' })).toHaveAttribute(
      'aria-current',
      'location',
    );
  });

  it('shows only the latest 12 questions in original order with the newest at the bottom', () => {
    const questions = Array.from({ length: 13 }, (_, index) =>
      message(`question-${index + 1}`, 'user', `提问 ${index + 1}`),
    );
    const onJump = vi.fn();
    render(
      <AssistantTurnNav
        messages={questions}
        onJump={onJump}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    const anchors = within(screen.getByRole('navigation', { name: '提问锚点' })).getAllByRole(
      'button',
    );
    expect(anchors).toHaveLength(12);
    expect(anchors[0]).toHaveAccessibleName('第 2 问：提问 2');
    expect(anchors.at(-1)).toHaveAccessibleName('第 13 问：提问 13');
    expect(anchors.at(-1)).not.toHaveAttribute('title');
    expect(anchors.at(-1)).toHaveAttribute('aria-current', 'location');

    fireEvent.click(anchors[0]!);
    fireEvent.click(anchors.at(-1)!);
    expect(onJump.mock.calls).toEqual([['question-2'], ['question-13']]);
  });

  it('shows the complete title on hover and keeps it open while entering the tooltip', async () => {
    const longTitle = '这是一段完整的问题标题，用来验证提示不会截断或被锚点滚动区域裁切。'.repeat(
      3,
    );
    render(
      <AssistantTurnNav
        messages={[message('long-question', 'user', longTitle)]}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    const anchor = screen.getByRole('button', { name: `第 1 问：${longTitle}` });
    fireEvent.mouseEnter(anchor);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent(`第 1 问：${longTitle}`);
    expect(anchor).toHaveAttribute('aria-describedby', tooltip.id);
    expect(tooltip.parentElement).toBe(document.body);

    fireEvent.mouseLeave(anchor);
    fireEvent.mouseEnter(tooltip);
    expect(screen.getByRole('tooltip')).toBe(tooltip);
    fireEvent.mouseLeave(tooltip);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
  });

  it('shows the associated title on keyboard focus and closes it after blur', async () => {
    render(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    const anchor = screen.getByRole('button', { name: '第 1 问：检查第一段' });
    fireEvent.focus(anchor);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('第 1 问：检查第一段');
    expect(anchor).toHaveAttribute('aria-describedby', tooltip.id);

    fireEvent.blur(anchor);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
  });

  it('keeps a long tooltip beside the anchor and remeasures it after a viewport resize', async () => {
    const longTitle = '很长的问题标题，用来验证提示会限制宽度并避开左侧锚点。'.repeat(8);
    let anchorRect = new DOMRect(5, 240, 22, 18);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('assistant-turn-anchor')) return anchorRect;
      if (this.getAttribute('role') === 'tooltip') return new DOMRect(0, 0, 360, 44);
      return new DOMRect();
    });
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);

    render(
      <AssistantTurnNav
        messages={[message('long-question', 'user', longTitle)]}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('button', { name: `第 1 问：${longTitle}` }));
    const tooltip = screen.getByRole('tooltip');
    const firstLeft = Number.parseFloat(tooltip.style.left);
    expect(firstLeft).toBeGreaterThanOrEqual(anchorRect.right + 8);
    expect(Number.parseFloat(tooltip.style.maxWidth)).toBeLessThanOrEqual(390 - firstLeft - 8);

    vi.stubGlobal('innerWidth', 320);
    anchorRect = new DOMRect(293, 240, 22, 18);
    fireEvent(window, new Event('resize'));
    await waitFor(() => {
      const rightEdge = 320 - Number.parseFloat(tooltip.style.right);
      expect(tooltip.style.left).toBe('');
      expect(rightEdge).toBeLessThanOrEqual(anchorRect.left - 8);
      expect(Number.parseFloat(tooltip.style.maxWidth)).toBeLessThanOrEqual(rightEdge - 8);
    });
  });

  it('centers the anchor list vertically while keeping the rail scrollable', () => {
    render(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={vi.fn()}
      />,
    );

    const styles = readFileSync(
      resolve(process.cwd(), 'src/assistant/assistant-turn-nav.css'),
      'utf8',
    );
    expect(styles).toMatch(/\.assistant-turn-nav \{[^}]*display: flex;[^}]*overflow-y: auto;/s);
    expect(styles).toMatch(/\.assistant-turn-tooltip \{[^}]*position: fixed;/s);
    expect(styles).toMatch(/\.assistant-turn-nav \{[^}]*grid-area: questions;/s);
    expect(styles).toContain('margin-block: auto;');

    const panelStyles = readFileSync(
      resolve(process.cwd(), 'src/assistant/assistant-panel.css'),
      'utf8',
    );
    expect(panelStyles).toMatch(
      /\.canvas-assistant-layout\.is-page \.canvas-assistant-transcript-layout\.has-questions \{[^}]*display: grid;[^}]*grid-template: ['"]questions transcript['"]/s,
    );
  });

  it('keeps report folding in the top toolbar', () => {
    const onToggleAll = vi.fn();
    render(
      <AssistantTurnNav
        messages={messages}
        onJump={vi.fn()}
        collapsed={false}
        onToggleAll={onToggleAll}
      />,
    );
    const navigation = screen.getByRole('navigation', { name: '提问锚点' });
    const toggleAll = screen.getByRole('button', { name: '收起全部汇报' });
    expect(navigation.parentElement).toHaveClass('assistant-turn-nav-layout');
    expect(navigation.parentElement).toContainElement(toggleAll);
    expect(navigation).not.toContainElement(toggleAll);
    fireEvent.click(toggleAll);
    expect(onToggleAll).toHaveBeenCalledOnce();
  });
});
