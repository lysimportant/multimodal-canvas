import { Copy, Plus, Search, Trash2 } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { AssistantConversationRecord } from './assistant-storage';
import './AssistantConversationSidebar.css';

export type AssistantConversationSidebarProps = {
  records: readonly AssistantConversationRecord[];
  activeConversationId: string | null;
  searchValue: string;
  streamingConversationId?: string | null;
  streamingConversationIds?: ReadonlySet<string>;
  headerControl?: ReactNode;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSearchChange: (value: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
};

type ConversationStatus = {
  label: string;
  kind: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted' | 'idle';
};

function getConversationStatus(
  record: AssistantConversationRecord,
  isStreaming: boolean,
): ConversationStatus {
  if (isStreaming || record.messages.some((message) => message.status === 'streaming')) {
    return { label: '运行中', kind: 'running' };
  }

  const latestAssistantMessage = [...record.messages]
    .reverse()
    .find((message) => message.role === 'assistant');

  switch (latestAssistantMessage?.status) {
    case 'completed':
      return { label: '已完成', kind: 'completed' };
    case 'failed':
      return { label: '失败', kind: 'failed' };
    case 'aborted':
      return { label: '已停止', kind: 'stopped' };
    case 'interrupted':
      return { label: '已中断', kind: 'interrupted' };
    default:
      return { label: '未开始', kind: 'idle' };
  }
}

function matchesSearch(record: AssistantConversationRecord, normalizedSearch: string) {
  if (!normalizedSearch) return true;

  return (
    record.title.toLocaleLowerCase().includes(normalizedSearch) ||
    record.messages.some((message) =>
      message.content.toLocaleLowerCase().includes(normalizedSearch),
    )
  );
}

export function AssistantConversationSidebar({
  records,
  activeConversationId,
  searchValue,
  streamingConversationId,
  streamingConversationIds,
  headerControl,
  onSelect,
  onNew,
  onSearchChange,
  onDuplicate,
  onDelete,
}: AssistantConversationSidebarProps) {
  const headingId = useId();
  const normalizedSearch = searchValue.trim().toLocaleLowerCase();
  const filteredRecords = records.filter((record) => matchesSearch(record, normalizedSearch));

  return (
    <aside className="assistant-conversation-sidebar" aria-labelledby={headingId}>
      <header className="assistant-conversation-sidebar__header">
        <div className="assistant-conversation-sidebar__heading-group">
          <h2 id={headingId} className="assistant-conversation-sidebar__heading">
            对话
          </h2>
          {headerControl}
        </div>
        <button
          className="assistant-conversation-sidebar__new"
          type="button"
          aria-label="新建对话"
          title="新建对话"
          onClick={onNew}
        >
          <Plus size={15} aria-hidden="true" />
          <span>新建</span>
        </button>
      </header>

      <label className="assistant-conversation-sidebar__search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          aria-label="搜索对话"
          placeholder="搜索标题或消息"
          value={searchValue}
          onChange={(event) => onSearchChange(event.target.value)}
        />
      </label>

      {filteredRecords.length > 0 ? (
        <nav className="assistant-conversation-sidebar__list" aria-label="会话列表">
          {filteredRecords.map((record) => {
            const isActive = record.id === activeConversationId;
            const status = getConversationStatus(
              record,
              record.id === streamingConversationId ||
                Boolean(streamingConversationIds?.has(record.id)),
            );
            const title = record.title.trim() || '未命名对话';

            const isRunning = status.kind === 'running';

            return (
              <div
                key={record.id}
                className={`assistant-conversation-sidebar__item${isActive ? ' is-active' : ''}`}
              >
                <button
                  className="assistant-conversation-sidebar__select"
                  type="button"
                  aria-label={`${title}，${status.label}${isActive ? '，当前会话' : ''}`}
                  aria-current={isActive ? 'true' : undefined}
                  title={title}
                  onClick={() => onSelect(record.id)}
                >
                  <span className="assistant-conversation-sidebar__item-copy">
                    <span className="assistant-conversation-sidebar__item-title">{title}</span>
                    <span
                      className="assistant-conversation-sidebar__status"
                      data-status={status.kind}
                    >
                      <span
                        className="assistant-conversation-sidebar__status-dot"
                        aria-hidden="true"
                      />
                      {status.label}
                    </span>
                  </span>
                </button>
                <span className="assistant-conversation-sidebar__actions">
                  <button
                    className="assistant-conversation-sidebar__action"
                    type="button"
                    aria-label={`复制对话：${title}${isRunning ? '，运行中不可操作' : ''}`}
                    title={isRunning ? '会话正在运行，暂不可复制' : `复制对话：${title}`}
                    disabled={isRunning}
                    onClick={() => onDuplicate(record.id)}
                  >
                    <Copy size={14} aria-hidden="true" />
                  </button>
                  <button
                    className="assistant-conversation-sidebar__action is-danger"
                    type="button"
                    aria-label={`删除对话：${title}${isRunning ? '，运行中不可操作' : ''}`}
                    title={isRunning ? '会话正在运行，暂不可删除' : `删除对话：${title}`}
                    disabled={isRunning}
                    onClick={() => {
                      if (
                        window.confirm(
                          `确定删除“${title}”吗？该 Agent 会话及其本地历史记录将被删除。`,
                        )
                      ) {
                        onDelete(record.id);
                      }
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </span>
              </div>
            );
          })}
        </nav>
      ) : (
        <p className="assistant-conversation-sidebar__empty" role="status">
          {records.length > 0 ? '没有匹配的对话' : '还没有对话'}
        </p>
      )}
    </aside>
  );
}
