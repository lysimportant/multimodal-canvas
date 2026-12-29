import { Popover } from 'antd';
import {
  Bot,
  Check,
  ChevronDown,
  Film,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Search,
  Star,
} from 'lucide-react';
import { useEffect, useMemo, useState, type MouseEvent } from 'react';

import { AppLink, appPaths } from '../routing';
import type { ModelEntry } from '../workspace/contracts';
import { modelSelectionKey } from './use-home-image-studio';

export type HomeComposerModelPopoverProps = {
  mediaKind: 'text' | 'image' | 'video';
  models: readonly ModelEntry[];
  selectedModel: ModelEntry | null;
  selectedModelKey?: string;
  loading: boolean;
  error: string | null;
  signedIn: boolean;
  compact?: boolean;
  triggerAriaLabel?: string;
  onSelectModel: (key: string) => void;
  onRefresh: () => void;
  onRequestLogin?: () => void;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

/** 首页创作台自定义模型选择器：按图片/视频/推理文本自动切换，统一 Popover 视觉并支持搜索、分组快筛与刷新。 */
export function HomeComposerModelPopover({
  mediaKind,
  models,
  selectedModel,
  selectedModelKey,
  loading,
  error,
  signedIn,
  compact = false,
  triggerAriaLabel,
  onSelectModel,
  onRefresh,
  onRequestLogin,
  onNavigate,
}: HomeComposerModelPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>('all');

  useEffect(() => {
    setQuery('');
    setGroupFilter('all');
  }, [mediaKind]);

  const isVideo = mediaKind === 'video';
  const isText = mediaKind === 'text';
  const kindTitle = isVideo ? '视频模型' : isText ? '推理模型' : '图片模型';

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const model of models) {
      const group = model.group?.trim();
      if (group && !seen.has(group)) {
        seen.add(group);
        list.push(group);
      }
    }
    return list;
  }, [models]);

  const filteredModels = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return models.filter((model) => {
      if (groupFilter !== 'all' && (model.group?.trim() || '') !== groupFilter) return false;
      if (!normalized) return true;
      return [model.name, model.id, model.group ?? '']
        .join(' ')
        .toLocaleLowerCase()
        .includes(normalized);
    });
  }, [groupFilter, models, query]);

  const selectedMaintenance = Boolean(
    selectedModel &&
    (selectedModel.maintenance || selectedModel.unavailableReason === 'model_maintenance'),
  );
  const triggerText = selectedModel
    ? selectedMaintenance
      ? `${selectedModel.name}（维护中）`
      : selectedModel.name
    : loading
      ? '加载模型…'
      : error
        ? '模型加载失败'
        : isText
          ? '默认推理模型'
          : signedIn
            ? `无可用${kindTitle}`
            : '登录后选模型';

  const triggerTitle = selectedModel?.group
    ? `${selectedModel.name} · ${selectedModel.group}`
    : triggerText;

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'click']}
      placement="topLeft"
      mouseEnterDelay={0.1}
      mouseLeaveDelay={0.18}
      destroyOnHidden
      styles={{ container: { padding: 0 } }}
      content={
        <div
          className="mc-home-model-popover"
          role="region"
          aria-label={isVideo ? '视频模型列表' : isText ? '推理模型列表' : '图片模型列表'}
        >
          <div className="mc-home-model-popover-head">
            <span className="mc-home-model-popover-title">
              {isVideo ? (
                <Film size={14} className="mc-home-model-kind-icon is-video" aria-hidden="true" />
              ) : isText ? (
                <Bot size={14} className="mc-home-model-kind-icon is-text" aria-hidden="true" />
              ) : (
                <ImageIcon
                  size={14}
                  className="mc-home-model-kind-icon is-image"
                  aria-hidden="true"
                />
              )}
              <strong>{kindTitle}</strong>
              <span className="mc-home-model-count">{models.length}</span>
            </span>

            {signedIn && (
              <button
                type="button"
                className="mc-home-popover-icon-btn"
                aria-label="刷新模型列表"
                disabled={loading}
                onClick={onRefresh}
              >
                <RefreshCw
                  size={13}
                  className={loading ? 'mc-home-spin' : undefined}
                  aria-hidden="true"
                />
              </button>
            )}
          </div>

          {signedIn && models.length > 0 && (
            <>
              <label className="mc-home-model-popover-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  placeholder="搜索模型名称或分组…"
                  aria-label="搜索模型"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>

              {groups.length >= 2 && (
                <div className="mc-home-model-groups" role="group" aria-label="模型分组筛选">
                  <button
                    type="button"
                    className={groupFilter === 'all' ? 'is-active' : undefined}
                    aria-pressed={groupFilter === 'all'}
                    onClick={() => setGroupFilter('all')}
                  >
                    全部
                  </button>
                  {groups.map((group) => (
                    <button
                      key={group}
                      type="button"
                      className={groupFilter === group ? 'is-active' : undefined}
                      aria-pressed={groupFilter === group}
                      onClick={() => setGroupFilter(group)}
                    >
                      {group}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {!signedIn ? (
            <div className="mc-home-model-popover-empty">
              <p>登录后自动同步你的可用{kindTitle}</p>
              <button
                type="button"
                className="mc-home-model-login-btn"
                onClick={() => {
                  setOpen(false);
                  onRequestLogin?.();
                }}
              >
                登录后加载模型
              </button>
            </div>
          ) : loading && models.length === 0 ? (
            <div className="mc-home-model-popover-empty">
              <Loader2 size={15} className="mc-home-spin" aria-hidden="true" />
              <p>正在加载{kindTitle}…</p>
            </div>
          ) : models.length === 0 ? (
            <div className={`mc-home-model-popover-empty${error ? ' is-error' : ''}`}>
              <p>{error ?? `暂无可用${kindTitle}`}</p>
              <AppLink
                to={appPaths.settings()}
                onClick={(event) => {
                  setOpen(false);
                  onNavigate?.(appPaths.settings(), event);
                }}
              >
                前往设置
              </AppLink>
            </div>
          ) : filteredModels.length === 0 ? (
            <div className="mc-home-model-popover-empty">
              <p>没有匹配的{kindTitle}</p>
            </div>
          ) : (
            <div className="mc-home-model-list" role="list">
              {filteredModels.map((model) => {
                const key = modelSelectionKey(model);
                const active = key === selectedModelKey;
                const maintenance = Boolean(
                  model.maintenance || model.unavailableReason === 'model_maintenance',
                );
                return (
                  <div key={key} role="listitem">
                    <button
                      type="button"
                      disabled={maintenance}
                      className={`mc-home-model-item${active ? ' is-active' : ''}${maintenance ? ' is-maintenance' : ''}`}
                      aria-pressed={active}
                      onClick={() => {
                        if (maintenance) return;
                        onSelectModel(key);
                        setOpen(false);
                      }}
                    >
                      <span className="mc-home-model-item-main">
                        <strong>{model.name}</strong>
                        {model.recommended && (
                          <span className="mc-home-model-rec">
                            <Star size={10} aria-hidden="true" />
                            推荐
                          </span>
                        )}
                        {maintenance && <span className="mc-home-model-maintenance">维护中</span>}
                      </span>
                      <span className="mc-home-model-item-meta">
                        {model.group && (
                          <span className="mc-home-model-group-tag">{model.group}</span>
                        )}
                        {active && (
                          <Check size={14} className="mc-home-model-check" aria-hidden="true" />
                        )}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      }
    >
      <button
        type="button"
        className={`mc-home-model-trigger${compact ? ' is-compact' : ''}${open ? ' is-open' : ''}${isVideo ? ' is-video' : isText ? ' is-text' : ' is-image'}`}
        aria-label={
          triggerAriaLabel ?? (isVideo ? '选择视频模型' : isText ? '选择推理模型' : '选择图片模型')
        }
        aria-expanded={open}
        title={triggerTitle}
      >
        {loading && !selectedModel ? (
          <Loader2
            size={13}
            className="mc-home-spin mc-home-model-trigger-icon"
            aria-hidden="true"
          />
        ) : isVideo ? (
          <Film size={13} className="mc-home-model-trigger-icon is-video" aria-hidden="true" />
        ) : isText ? (
          <Bot size={13} className="mc-home-model-trigger-icon is-text" aria-hidden="true" />
        ) : (
          <ImageIcon size={13} className="mc-home-model-trigger-icon is-image" aria-hidden="true" />
        )}
        <span className="mc-home-model-trigger-name">{triggerText}</span>
        <ChevronDown size={13} className="mc-home-model-trigger-chevron" aria-hidden="true" />
      </button>
    </Popover>
  );
}
