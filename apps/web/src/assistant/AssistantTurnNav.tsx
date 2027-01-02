import { ChevronsDownUp, ChevronsUpDown, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AssistantMessageRecord } from './assistant-storage';
import './assistant-turn-nav.css';

type AssistantTurnNavProps = {
  messages: readonly AssistantMessageRecord[];
  currentId?: string;
  onJump: (id: string) => void;
  collapsed: boolean;
  onToggleAll: () => void;
  variant?: 'assistant' | 'canvas-sidebar';
  railCollapsed?: boolean;
  onToggleRail?: () => void;
};

const MAX_VISIBLE_QUESTION_ANCHORS = 12;
const TOOLTIP_CLOSE_DELAY_MS = 120;
const TOOLTIP_VIEWPORT_GUTTER = 8;
const TOOLTIP_ANCHOR_GAP = 8;
const TOOLTIP_MAX_WIDTH = 360;

type ActiveTooltip = {
  id: string;
  anchor: HTMLButtonElement;
  left?: number;
  right?: number;
  top: number;
  maxWidth: number;
};

function measureTooltipPosition(anchor: HTMLButtonElement, tooltipHeight = 0) {
  const anchorBounds = anchor.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const rightStart = anchorBounds.right + TOOLTIP_ANCHOR_GAP;
  const leftEnd = anchorBounds.left - TOOLTIP_ANCHOR_GAP;
  const rightAvailable = Math.min(
    TOOLTIP_MAX_WIDTH,
    viewportWidth - rightStart - TOOLTIP_VIEWPORT_GUTTER,
  );
  const leftAvailable = Math.min(TOOLTIP_MAX_WIDTH, leftEnd - TOOLTIP_VIEWPORT_GUTTER);
  const showOnRight = rightAvailable >= leftAvailable;
  const top = Math.min(
    Math.max(
      TOOLTIP_VIEWPORT_GUTTER,
      anchorBounds.top + anchorBounds.height / 2 - tooltipHeight / 2,
    ),
    Math.max(TOOLTIP_VIEWPORT_GUTTER, window.innerHeight - tooltipHeight - TOOLTIP_VIEWPORT_GUTTER),
  );

  return {
    left: showOnRight ? rightStart : undefined,
    right: showOnRight ? undefined : viewportWidth - leftEnd,
    top,
    maxWidth: Math.max(1, showOnRight ? rightAvailable : leftAvailable),
  };
}

export function AssistantTurnNav({
  messages,
  currentId,
  onJump,
  collapsed,
  onToggleAll,
  variant = 'assistant',
  railCollapsed = false,
  onToggleRail,
}: AssistantTurnNavProps) {
  const railRef = useRef<HTMLElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const anchorRefs = useRef(new Map<string, HTMLButtonElement>());
  const interactionRef = useRef<{ hoveredId: string | null; focusedId: string | null }>({
    hoveredId: null,
    focusedId: null,
  });
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tooltip, setTooltip] = useState<ActiveTooltip | null>(null);
  const tooltipId = useId();
  const questions = useMemo(() => {
    let number = 0;
    return messages.flatMap((message) => {
      if (message.role !== 'user') return [];
      number += 1;
      const text = message.content.replace(/\s+/g, ' ').trim();
      return [{ id: message.id, number, text }];
    });
  }, [messages]);
  const visibleQuestions = questions.slice(-MAX_VISIBLE_QUESTION_ANCHORS);
  const activeId = visibleQuestions.some((question) => question.id === currentId)
    ? currentId
    : visibleQuestions.at(-1)?.id;

  useLayoutEffect(() => {
    const rail = railRef.current;
    const active = rail?.querySelector<HTMLButtonElement>('[aria-current="location"]');
    if (!rail || !active) return;
    const railBounds = rail.getBoundingClientRect();
    const activeBounds = active.getBoundingClientRect();
    if (activeBounds.top < railBounds.top) {
      rail.scrollTop -= railBounds.top - activeBounds.top;
    } else if (activeBounds.bottom > railBounds.bottom) {
      rail.scrollTop += activeBounds.bottom - railBounds.bottom;
    }
  }, [activeId, questions.length]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!tooltip) return;

    const updatePosition = () => {
      if (!tooltip.anchor.isConnected) {
        setTooltip((current) => (current?.id === tooltip.id ? null : current));
        return;
      }

      const measured = measureTooltipPosition(
        tooltip.anchor,
        tooltipRef.current?.getBoundingClientRect().height,
      );

      setTooltip((current) => {
        if (
          current?.id !== tooltip.id ||
          (current.left === measured.left &&
            current.right === measured.right &&
            current.top === measured.top &&
            current.maxWidth === measured.maxWidth)
        ) {
          return current;
        }
        return { ...current, ...measured };
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [tooltip?.id, tooltip?.maxWidth]);

  function clearCloseTimer() {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  function scheduleTooltipClose(id: string) {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      const { hoveredId, focusedId } = interactionRef.current;
      if (hoveredId === id || focusedId === id) return;

      if (focusedId) {
        const focusedAnchor = anchorRefs.current.get(focusedId);
        if (focusedAnchor) {
          setTooltip({
            id: focusedId,
            anchor: focusedAnchor,
            ...measureTooltipPosition(focusedAnchor),
          });
          return;
        }
      }

      setTooltip((current) => (current?.id === id ? null : current));
    }, TOOLTIP_CLOSE_DELAY_MS);
  }

  function showTooltip(id: string, anchor: HTMLButtonElement) {
    clearCloseTimer();
    setTooltip({
      id,
      anchor,
      ...measureTooltipPosition(anchor),
    });
  }

  function handleAnchorEnter(id: string, anchor: HTMLButtonElement) {
    interactionRef.current.hoveredId = id;
    showTooltip(id, anchor);
  }

  function handleAnchorLeave(id: string) {
    if (interactionRef.current.hoveredId === id) interactionRef.current.hoveredId = null;
    scheduleTooltipClose(id);
  }

  function handleAnchorFocus(id: string, anchor: HTMLButtonElement) {
    interactionRef.current.focusedId = id;
    showTooltip(id, anchor);
  }

  function handleAnchorBlur(id: string) {
    if (interactionRef.current.focusedId === id) interactionRef.current.focusedId = null;
    scheduleTooltipClose(id);
  }

  if (visibleQuestions.length === 0 && variant !== 'canvas-sidebar') return null;

  const tooltipQuestion = tooltip
    ? questions.find((question) => question.id === tooltip.id)
    : undefined;
  const tooltipLabel = tooltipQuestion
    ? `\u7b2c ${tooltipQuestion.number} \u95ee${tooltipQuestion.text ? `\uff1a${tooltipQuestion.text}` : '\uff1a\u7a7a\u63d0\u95ee'}`
    : '';

  const collapseLabel = collapsed
    ? '\u5c55\u5f00\u5168\u90e8\u6c47\u62a5'
    : '\u6536\u8d77\u5168\u90e8\u6c47\u62a5';
  const ToggleIcon = collapsed ? ChevronsUpDown : ChevronsDownUp;
  const railToggleLabel = railCollapsed
    ? '\u5c55\u5f00\u5bf9\u8bdd\u951a\u70b9'
    : '\u6536\u8d77\u5bf9\u8bdd\u951a\u70b9';
  const RailToggleIcon = railCollapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <div
      className={`assistant-turn-nav-layout${variant === 'canvas-sidebar' ? ' is-canvas-sidebar' : ''}${railCollapsed ? ' is-rail-collapsed' : ''}`}
    >
      {variant === 'canvas-sidebar' && onToggleRail ? (
        <button
          type="button"
          className="assistant-turn-rail-toggle"
          aria-label={railToggleLabel}
          title={railToggleLabel}
          aria-expanded={!railCollapsed}
          onClick={onToggleRail}
        >
          <RailToggleIcon size={16} aria-hidden="true" />
        </button>
      ) : null}
      {!railCollapsed && visibleQuestions.length > 0 ? (
        <nav ref={railRef} className="assistant-turn-nav" aria-label={'\u63d0\u95ee\u951a\u70b9'}>
          <ol className="assistant-turn-anchor-list">
            {visibleQuestions.map(({ id, number, text }) => {
              const label = `\u7b2c ${number} \u95ee${text ? `\uff1a${text}` : '\uff1a\u7a7a\u63d0\u95ee'}`;
              return (
                <li key={id}>
                  <button
                    ref={(anchor) => {
                      if (anchor) anchorRefs.current.set(id, anchor);
                      else anchorRefs.current.delete(id);
                    }}
                    type="button"
                    className="assistant-turn-anchor"
                    aria-label={label}
                    aria-current={id === activeId ? 'location' : undefined}
                    aria-describedby={tooltip?.id === id ? tooltipId : undefined}
                    onMouseEnter={(event) => handleAnchorEnter(id, event.currentTarget)}
                    onMouseLeave={() => handleAnchorLeave(id)}
                    onFocus={(event) => handleAnchorFocus(id, event.currentTarget)}
                    onBlur={() => handleAnchorBlur(id)}
                    onClick={() => onJump(id)}
                  >
                    <span aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
      {variant !== 'canvas-sidebar' ? (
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
      ) : null}
      {tooltip &&
        tooltipLabel &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            className="assistant-turn-tooltip"
            role="tooltip"
            style={{
              left: tooltip.left,
              right: tooltip.right,
              top: tooltip.top,
              maxWidth: tooltip.maxWidth,
            }}
            onMouseEnter={() => {
              interactionRef.current.hoveredId = tooltip.id;
              clearCloseTimer();
            }}
            onMouseLeave={() => {
              if (interactionRef.current.hoveredId === tooltip.id) {
                interactionRef.current.hoveredId = null;
              }
              scheduleTooltipClose(tooltip.id);
            }}
          >
            {tooltipLabel}
          </div>,
          document.body,
        )}
    </div>
  );
}
