import { ChevronLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, List } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { AssistantMessageRecord } from './assistant-storage';
import './assistant-turn-nav.css';

type AssistantTurnNavProps = {
  messages: readonly AssistantMessageRecord[];
  currentId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJump: (id: string) => void;
  collapsed: boolean;
  onToggleAll: () => void;
};

function questionPosition(messages: readonly AssistantMessageRecord[], currentId?: string) {
  let total = 0;
  let position = 0;
  let previous: string | undefined;
  let next: string | undefined;
  let last: string | undefined;
  let penultimate: string | undefined;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    total += 1;
    if (message.id === currentId) {
      position = total;
      previous = last;
    } else if (position && next === undefined) {
      next = message.id;
    }
    penultimate = last;
    last = message.id;
  }
  return position
    ? { total, position, previous, next, current: currentId }
    : { total, position: total, previous: penultimate, next: undefined, current: last };
}

type QuestionDirectoryProps = {
  id: string;
  messages: readonly AssistantMessageRecord[];
  currentId?: string;
  onChoose: (id: string) => void;
  onClose: () => void;
};

function QuestionDirectory({ id, messages, currentId, onChoose, onClose }: QuestionDirectoryProps) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const questions = useMemo(() => {
    let number = 0;
    return messages.flatMap((message) => {
      if (message.role !== 'user') return [];
      number += 1;
      const text = message.content.replace(/\s+/g, ' ').trim();
      return [{ id: message.id, number, text, searchText: text.toLowerCase() }];
    });
  }, [messages]);
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = needle
    ? questions.filter(({ searchText }) => searchText.includes(needle))
    : questions;

  useLayoutEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
  }, []);

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    const inSearch = event.target === searchRef.current;
    if (inSearch && event.key === 'Enter' && visible.length > 0) {
      event.preventDefault();
      onChoose(visible[0].id);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    if (inSearch && (event.key === 'Home' || event.key === 'End')) return;
    const rows = Array.from(listRef.current?.querySelectorAll('button') ?? []);
    if (!rows.length) return;
    const index = rows.findIndex((row) => row === event.target);
    if (!inSearch && index < 0) return;

    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) {
      searchRef.current?.focus();
      return;
    }
    let next = 0;
    if (event.key === 'End' || (inSearch && event.key === 'ArrowUp')) next = rows.length - 1;
    else if (event.key === 'ArrowDown') next = Math.min(index + 1, rows.length - 1);
    else if (event.key === 'ArrowUp') next = index - 1;
    rows[next].focus();
  }

  return (
    <section
      id={id}
      className="assistant-turn-directory"
      role="dialog"
      aria-label="提问目录"
      onKeyDown={handleKeys}
    >
      <input
        ref={searchRef}
        type="search"
        className="canvas-assistant-search-input"
        aria-label="搜索提问"
        placeholder="搜索提问"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {visible.length ? (
        <ol ref={listRef} className="assistant-turn-directory-list">
          {visible.map(({ id: questionId, number, text }) => (
            <li key={questionId}>
              <button
                type="button"
                className="assistant-turn-directory-item"
                aria-current={questionId === currentId ? 'true' : undefined}
                onClick={() => onChoose(questionId)}
              >
                <span className="assistant-turn-number">{number}</span>
                <span className="assistant-turn-preview">{text || '空提问'}</span>
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="assistant-turn-empty" role="status">
          没有匹配的提问
        </p>
      )}
    </section>
  );
}

export function AssistantTurnNav({
  messages,
  currentId,
  open,
  onOpenChange,
  onJump,
  collapsed,
  onToggleAll,
}: AssistantTurnNavProps) {
  const navigation = useMemo(() => questionPosition(messages, currentId), [messages, currentId]);
  const directoryId = useId();
  const navRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const directoryOpen = open && navigation.total > 0;

  useLayoutEffect(() => {
    if (directoryOpen) {
      restoreFocus.current = true;
    } else if (restoreFocus.current) {
      triggerRef.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
    }
  }, [directoryOpen]);

  useEffect(() => {
    if (!directoryOpen) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !navRef.current?.contains(event.target)) {
        restoreFocus.current = false;
        onOpenChange(false);
      }
    }
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [directoryOpen, onOpenChange]);

  if (!navigation.total) return null;

  const collapseLabel = collapsed ? '展开全部汇报' : '收起全部汇报';
  const ToggleIcon = collapsed ? ChevronsUpDown : ChevronsDownUp;
  return (
    <nav
      ref={navRef}
      className="assistant-turn-nav"
      aria-label="提问导航"
      onBlur={(event) => {
        if (
          directoryOpen &&
          restoreFocus.current &&
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          restoreFocus.current = false;
          onOpenChange(false);
        }
      }}
    >
      <div className="assistant-turn-nav-controls">
        <button
          type="button"
          aria-label="上一问"
          title="上一问"
          disabled={!navigation.previous}
          onClick={() => navigation.previous && onJump(navigation.previous)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <output
          className="assistant-turn-position"
          aria-live="off"
          aria-label={`第 ${navigation.position} 问，共 ${navigation.total} 问`}
        >
          {navigation.position} / {navigation.total}
        </output>
        <button
          type="button"
          aria-label="下一问"
          title="下一问"
          disabled={!navigation.next}
          onClick={() => navigation.next && onJump(navigation.next)}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
        <button
          ref={triggerRef}
          type="button"
          aria-label="提问目录"
          title="提问目录"
          aria-haspopup="dialog"
          aria-expanded={directoryOpen}
          aria-controls={directoryOpen ? directoryId : undefined}
          onClick={() => onOpenChange(!directoryOpen)}
        >
          <List size={14} aria-hidden="true" />
          <span>提问目录</span>
        </button>
        <button
          type="button"
          className="assistant-turn-toggle-all"
          aria-label={collapseLabel}
          title={collapseLabel}
          onClick={onToggleAll}
        >
          <ToggleIcon size={14} aria-hidden="true" />
          <span>{collapseLabel}</span>
        </button>
      </div>
      {directoryOpen && (
        <QuestionDirectory
          id={directoryId}
          messages={messages}
          currentId={navigation.current}
          onClose={() => onOpenChange(false)}
          onChoose={(id) => {
            onOpenChange(false);
            onJump(id);
          }}
        />
      )}
    </nav>
  );
}
