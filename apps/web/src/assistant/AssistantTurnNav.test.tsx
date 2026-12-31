import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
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
  message('first', 'user', '检查第一幕'),
  message('reply-first', 'assistant', '这是第一幕的汇报'),
  message('second', 'user', '标记\nCamera 方向'),
  message('reply-second', 'assistant', '相机 Camera 的汇报'),
  message('third', 'user', '调整最终段落'),
];

function Harness({
  currentId = 'second',
  onJump = vi.fn(),
}: {
  currentId?: string;
  onJump?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  return (
    <>
      <AssistantTurnNav
        messages={messages}
        currentId={currentId}
        open={open}
        onOpenChange={setOpen}
        onJump={onJump}
        collapsed={collapsed}
        onToggleAll={() => setCollapsed((value) => !value)}
      />
      <button type="button">目录外按钮</button>
    </>
  );
}

afterEach(cleanup);

describe('AssistantTurnNav', () => {
  it('hides without a user message and renders no closed directory', () => {
    const props = {
      open: false,
      onOpenChange: vi.fn(),
      onJump: vi.fn(),
      collapsed: false,
      onToggleAll: vi.fn(),
    };
    const assistant = message('only-reply', 'assistant', '汇报');
    const { rerender } = render(<AssistantTurnNav {...props} messages={[assistant]} />);
    expect(screen.queryByRole('navigation', { name: '提问导航' })).not.toBeInTheDocument();

    const question = message('question', 'user', '提问');
    const getContent = vi.fn(() => '提问');
    Object.defineProperty(question, 'content', { get: getContent });
    rerender(<AssistantTurnNav {...props} messages={[question, assistant]} />);
    rerender(
      <AssistantTurnNav {...props} messages={[question, { ...assistant, content: '流式更新' }]} />,
    );
    expect(screen.getByRole('navigation', { name: '提问导航' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '提问目录' })).not.toBeInTheDocument();
    expect(getContent).not.toHaveBeenCalled();
  });

  it('navigates only between questions and falls back to the latest question', () => {
    const onJump = vi.fn();
    const { rerender } = render(<Harness onJump={onJump} />);
    expect(screen.getByLabelText('第 2 问，共 3 问')).toHaveTextContent('2 / 3');
    fireEvent.click(screen.getByRole('button', { name: '上一问' }));
    fireEvent.click(screen.getByRole('button', { name: '下一问' }));
    expect(onJump.mock.calls).toEqual([['first'], ['third']]);

    rerender(<Harness currentId="reply-first" onJump={onJump} />);
    expect(screen.getByLabelText('第 3 问，共 3 问')).toHaveTextContent('3 / 3');
    expect(screen.getByRole('button', { name: '下一问' })).toBeDisabled();
    rerender(<Harness currentId="first" onJump={onJump} />);
    expect(screen.getByRole('button', { name: '上一问' })).toBeDisabled();
  });

  it('searches the questions, handles no matches and activates a match with Enter', () => {
    const onJump = vi.fn();
    render(<Harness onJump={onJump} />);
    const trigger = screen.getByRole('button', { name: '提问目录' });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const directory = screen.getByRole('dialog', { name: '提问目录' });
    const search = within(directory).getByRole('searchbox', { name: '搜索提问' });
    expect(search).toHaveFocus();
    expect(within(directory).getAllByRole('button')).toHaveLength(3);
    expect(within(directory).getByRole('button', { name: /Camera 方向/ })).toHaveAttribute(
      'aria-current',
      'true',
    );

    fireEvent.change(search, { target: { value: '不存在' } });
    expect(within(directory).getByRole('status')).toHaveTextContent('没有匹配的提问');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onJump).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: '  CAMERA   方向 ' } });
    expect(within(directory).getAllByRole('button')).toHaveLength(1);
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(onJump).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onJump).toHaveBeenCalledExactlyOnceWith('second');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('supports keyboard movement and Escape, then restores focus after selection', () => {
    const onJump = vi.fn();
    render(<Harness onJump={onJump} />);
    const trigger = screen.getByRole('button', { name: '提问目录' });
    fireEvent.click(trigger);
    const search = screen.getByRole('searchbox', { name: '搜索提问' });
    const directory = screen.getByRole('dialog', { name: '提问目录' });
    const [first, second, third] = within(directory).getAllByRole('button');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: 'End' });
    expect(third).toHaveFocus();
    fireEvent.keyDown(third, { key: 'Escape' });
    expect(directory).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: /调整最终段落/ }));
    expect(onJump).toHaveBeenCalledExactlyOnceWith('third');
    expect(trigger).toHaveFocus();
  });

  it('closes when the user leaves the directory and toggles all reports from one button', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '收起全部汇报' }));
    fireEvent.click(screen.getByRole('button', { name: '展开全部汇报' }));
    expect(screen.getByRole('button', { name: '收起全部汇报' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '提问目录' }));
    const outside = screen.getByRole('button', { name: '目录外按钮' });
    fireEvent.pointerDown(outside);
    outside.focus();
    expect(screen.queryByRole('dialog', { name: '提问目录' })).not.toBeInTheDocument();
    expect(outside).toHaveFocus();
  });
});
