import { Check, RefreshCw, Search, X } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { CanvasAssistantModelSelection } from '@multimodal-canvas/domain';
import { isImeKeyboardEvent } from '../ime';
import type { AssistantCatalogTextModel } from './assistant-client';
import './assistant-model-picker.css';

type Props = {
  models: readonly AssistantCatalogTextModel[];
  selected?: CanvasAssistantModelSelection;
  onChoose: (entry: AssistantCatalogTextModel) => void;
  onRefresh?: () => Promise<unknown> | void;
  onClose: () => void;
};

function reveal(list: HTMLElement | null, selector: string) {
  if (!list) return;
  const item = list.querySelector<HTMLElement>(selector);
  if (!item) {
    list.scrollTop = 0;
    return;
  }
  const top = item.offsetTop;
  const bottom = top + item.offsetHeight;
  if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight)
    list.scrollTop = top - (list.clientHeight - item.offsetHeight) / 2;
}

export function AssistantModelPicker({ models, selected, onChoose, onRefresh, onClose }: Props) {
  const [query, setQuery] = useState('');
  // null 表示全部，保留名称恰为 all 的真实分组。
  const [group, setGroup] = useState<string | null>(selected?.group ?? null);
  const [searchGroup, setSearchGroup] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const groups = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const { matches, byGroup } = useMemo(() => {
    const matches: AssistantCatalogTextModel[] = [];
    const byGroup = new Map<string, AssistantCatalogTextModel[]>();
    for (const model of models) {
      const name = model.group;
      if (!name || !model.credentialId) continue;
      if (
        needle &&
        ![name, model.id, model.name].some((value) => value?.toLowerCase().includes(needle))
      )
        continue;
      const entries = byGroup.get(name);
      if (entries) entries.push(model);
      else byGroup.set(name, [model]);
      matches.push(model);
    }
    return { matches, byGroup };
  }, [models, needle]);
  const filter = needle ? searchGroup : group;
  const current = filter !== null && byGroup.has(filter) ? filter : null;
  const visible = current === null ? matches : byGroup.get(current)!;
  const currentIndex = visible.findIndex(
    (entry) =>
      entry.id === selected?.modelAlias &&
      entry.group === selected.group &&
      entry.credentialId === selected.credentialId,
  );

  // 保持浮层在卡片内。窗口很矮或输入内容很长时，临时占用输入框上方和输入区。
  useLayoutEffect(() => {
    const dialog = popup.current;
    const composer = dialog?.parentElement;
    const panel = composer?.parentElement;
    if (!dialog || !composer || !panel) return;
    const measure = () => {
      const room = panel.clientHeight - composer.offsetHeight - 8;
      const compact = room < 175;
      dialog.classList.toggle('is-compact', compact);
      dialog.style.maxHeight = Math.max(0, compact ? panel.clientHeight - 16 : room) + 'px';
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(measure);
    resize.observe(panel);
    resize.observe(composer);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    reveal(groups.current, '[aria-pressed="true"]');
  }, [current, needle, byGroup]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    if (!needle) reveal(list.current, '[aria-selected="true"]');
  }, [current, needle, currentIndex]);

  function updateSearch(text: string) {
    setQuery(text);
    setSearchGroup(null);
  }
  async function refresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    setFailed(false);
    try {
      const result = await onRefresh();
      if (result && typeof result === 'object' && 'isError' in result && result.isError)
        setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setRefreshing(false);
    }
  }
  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (isImeKeyboardEvent(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    const { key, target } = event;
    const inSearch = target === search.current;
    const inGroups = groups.current?.contains(target as Node);
    const inModels = list.current?.contains(target as Node);
    if (!inSearch && !inGroups && !inModels) return;
    if (inSearch && key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const first = visible[!needle && currentIndex >= 0 ? currentIndex : 0];
      if (first) onChoose(first);
      return;
    }
    if (inModels && key === 'ArrowLeft') {
      groups.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    } else if (inGroups && key === 'ArrowRight') {
      list.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
    } else if (
      key === 'ArrowDown' ||
      key === 'ArrowUp' ||
      (!inSearch && (key === 'Home' || key === 'End'))
    ) {
      const pane = inGroups ? groups.current : list.current;
      const rows = pane?.querySelectorAll('button');
      if (!rows?.length) return;
      const index = Array.prototype.indexOf.call(rows, target);
      if (key === 'ArrowUp' && index === 0) search.current?.focus();
      else if (key === 'Home' || (inSearch && key === 'ArrowDown')) rows[0].focus();
      else if (key === 'End' || (inSearch && key === 'ArrowUp')) rows[rows.length - 1].focus();
      else rows[Math.min(rows.length - 1, index + (key === 'ArrowDown' ? 1 : -1))]?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div
      className="canvas-assistant-popover assistant-model-picker"
      ref={popup}
      role="dialog"
      aria-label="对话模型列表"
      onKeyDown={handleKeys}
    >
      <div className="assistant-model-toolbar">
        <label className="assistant-model-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={search}
            type="search"
            aria-label="搜索对话模型"
            placeholder="搜索模型或分组…"
            value={query}
            onChange={(e) => updateSearch(e.target.value)}
            autoFocus={!window.matchMedia?.('(pointer: coarse)').matches}
          />
        </label>
        {onRefresh && (
          <button
            type="button"
            className="canvas-assistant-icon-btn"
            aria-label="刷新模型目录"
            title="刷新模型目录"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw
              size={15}
              className={refreshing ? 'canvas-assistant-ball-spinner' : undefined}
            />
          </button>
        )}
        <button
          type="button"
          className="canvas-assistant-icon-btn"
          aria-label="关闭模型列表"
          title="关闭模型列表"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {failed && (
        <div className="assistant-model-error" role="alert">
          模型目录刷新失败，请重试。
        </div>
      )}
      <div className="assistant-model-columns">
        <div className="assistant-model-groups" ref={groups} role="group" aria-label="模型分组">
          {[null, ...byGroup.keys()].map((name) => {
            const label = name ?? '全部';
            const active = current === name;
            return (
              <button
                key={JSON.stringify(name)}
                type="button"
                aria-label={label}
                aria-pressed={active}
                title={label}
                tabIndex={active ? 0 : -1}
                onClick={() => (needle ? setSearchGroup(name) : setGroup(name))}
              >
                <span>{label}</span>
                <small>{name === null ? matches.length : byGroup.get(name)!.length}</small>
              </button>
            );
          })}
        </div>
        <div
          className="assistant-model-list"
          ref={list}
          role="listbox"
          aria-label="模型选项"
          aria-busy={refreshing}
        >
          {!visible.length && (
            <p className="assistant-model-empty" role="status">
              {refreshing
                ? '正在刷新模型目录…'
                : needle
                  ? '没有匹配的可用文本模型'
                  : '暂无可用文本模型'}
            </p>
          )}
          {visible.map((entry, index) => {
            const label = entry.group + ' · ' + entry.id;
            const active = currentIndex === index;
            return (
              <button
                key={JSON.stringify([entry.credentialId, entry.group, entry.id])}
                type="button"
                role="option"
                aria-selected={active}
                aria-label={label}
                title={label}
                tabIndex={index === Math.max(0, currentIndex) ? 0 : -1}
                onClick={() => onChoose(entry)}
              >
                <span className="assistant-model-id">{entry.id}</span>
                {current === null && <small>{entry.group}</small>}
                {active && <Check size={15} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
