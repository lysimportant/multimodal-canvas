import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantConversationSidebar } from './AssistantConversationSidebar';
import { createEmptyConversation, type AssistantConversationRecord } from './assistant-storage';

function conversation(id: string, title: string, messageContent = '') {
  const record = createEmptyConversation({
    accountId: 'account-1',
    projectId: 'project-1',
    id,
    title,
  });
  if (messageContent) {
    record.messages.push({
      id: `${id}-message`,
      role: 'user',
      content: messageContent,
      status: 'completed',
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:00:00.000Z',
      requestIds: [],
      runIds: [],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    });
  }
  return record;
}

const records: AssistantConversationRecord[] = [
  conversation('design', '角色设计讨论', 'Need winter clothes'),
  conversation('lighting', '灯光方案', '尝试柔和的侧逆光'),
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AssistantConversationSidebar', () => {
  it('creates a conversation with mouse and keyboard activation', async () => {
    const user = userEvent.setup();
    const onNew = vi.fn();
    render(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue=""
        onSelect={vi.fn()}
        onNew={onNew}
        onSearchChange={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '新建对话' }));
    await user.keyboard('{Enter}');
    expect(onNew).toHaveBeenCalledTimes(2);
  });

  it('selects a conversation with mouse and keyboard and marks the active item', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue=""
        onSelect={onSelect}
        onNew={vi.fn()}
        onSearchChange={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const list = screen.getByRole('navigation', { name: '会话列表' });
    expect(list.querySelectorAll('button button')).toHaveLength(0);
    const design = within(list).getByRole('button', { name: '角色设计讨论，未开始，当前会话' });
    const lighting = within(list).getByRole('button', { name: '灯光方案，未开始' });
    expect(design).toHaveAttribute('aria-current', 'true');
    expect(design).toHaveAttribute('title', '角色设计讨论');

    await user.click(lighting);
    screen.getByRole('searchbox', { name: '搜索对话' }).focus();
    await user.tab();
    await user.keyboard('{Enter}');

    expect(onSelect.mock.calls).toEqual([['lighting'], ['design']]);
  });

  it('filters by title and message text and reports an empty result', () => {
    const onSearchChange = vi.fn();
    const { rerender } = render(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue=""
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={onSearchChange}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索对话' }), {
      target: { value: '  WINTER  ' },
    });
    expect(onSearchChange).toHaveBeenCalledExactlyOnceWith('  WINTER  ');

    rerender(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue="WINTER"
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={onSearchChange}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('button', { name: '角色设计讨论，未开始，当前会话' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '灯光方案，未开始' })).not.toBeInTheDocument();

    rerender(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue="missing"
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={onSearchChange}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('没有匹配的对话');
  });

  it('shows running state from the active streaming marker and message state', () => {
    const streamingRecord = conversation('streaming', '正在生成');
    streamingRecord.messages.push({
      id: 'streaming-message',
      role: 'assistant',
      content: '处理中',
      status: 'streaming',
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:00:00.000Z',
      requestIds: [],
      runIds: [],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    });

    render(
      <AssistantConversationSidebar
        records={[records[0], conversation('marked', '状态标记运行中'), streamingRecord]}
        activeConversationId="design"
        streamingConversationId="marked"
        searchValue=""
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '状态标记运行中，运行中' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '正在生成，运行中' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '复制对话：状态标记运行中，运行中不可操作' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: '删除对话：正在生成，运行中不可操作' }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: '角色设计讨论，未开始，当前会话' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('defines horizontal overflow guards for narrow layouts', () => {
    render(
      <AssistantConversationSidebar
        records={[conversation('long-title', 'a'.repeat(250))]}
        activeConversationId="long-title"
        searchValue=""
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const styles = readFileSync(
      resolve(process.cwd(), 'src/assistant/AssistantConversationSidebar.css'),
      'utf8',
    );
    expect(styles).toMatch(
      /\.assistant-conversation-sidebar \{[^}]*min-width: 0;[^}]*overflow-x: hidden;/s,
    );
    expect(styles).toMatch(
      /\.assistant-conversation-sidebar__list \{[^}]*min-width: 0;[^}]*overflow-x: hidden;/s,
    );
    expect(styles).toContain('@media (max-width: 320px)');
  });

  it('duplicates a conversation and confirms deletion before invoking callbacks', async () => {
    const user = userEvent.setup();
    const onDuplicate = vi.fn();
    const onDelete = vi.fn();
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);

    render(
      <AssistantConversationSidebar
        records={records}
        activeConversationId="design"
        searchValue=""
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onSearchChange={vi.fn()}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
      />,
    );

    await user.click(screen.getByRole('button', { name: '复制对话：角色设计讨论' }));
    await user.click(screen.getByRole('button', { name: '删除对话：角色设计讨论' }));
    expect(onDuplicate).toHaveBeenCalledExactlyOnceWith('design');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '删除对话：角色设计讨论' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onDelete).toHaveBeenCalledExactlyOnceWith('design');
  });
});
