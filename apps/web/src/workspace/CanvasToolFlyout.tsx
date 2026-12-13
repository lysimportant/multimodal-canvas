import { Button } from '@multimodal-canvas/ui';
import { Layers, SlidersHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

export type NodeToolsMode = 'hover' | 'click' | 'keyboard' | null;

/** 浮层与触发器共用交互边界；清空子菜单挂到内部 dialog，不会被当成外部点击。 */
export function CanvasToolFlyout({
  topbarTrigger,
  mode,
  onChange,
  children,
}: {
  topbarTrigger?: RefObject<HTMLButtonElement | null>;
  mode: NodeToolsMode;
  onChange: (mode: NodeToolsMode) => void;
  children: ReactNode;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const defaultTrigger = useRef<HTMLButtonElement>(null);
  const trigger = topbarTrigger ?? defaultTrigger;
  const label = topbarTrigger ? '画布编辑工具' : '节点工具';
  const panel = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = mode !== null;

  useEffect(() => {
    if (mode !== 'keyboard') return;
    const first = panel.current?.querySelector<HTMLButtonElement>('button:enabled');
    (first ?? panel.current)?.focus();
  }, [mode]);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: Event) {
      if (!root.current?.contains(event.target as Node)) onChange(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      // 子菜单优先响应 Escape；下一次再关闭节点工具。
      if (panel.current?.querySelector('[aria-haspopup="menu"][aria-expanded="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onChange(null);
      trigger.current?.focus();
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', escape);
    return () => {
      clearTimeout(leaveTimer.current);
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open, onChange, trigger]);

  return (
    <div
      className={topbarTrigger ? 'topbar-edit-tools' : 'desktop-node-tools'}
      ref={root}
      onPointerEnter={(event) => {
        clearTimeout(leaveTimer.current);
        if (event.pointerType === 'mouse' && !open) onChange('hover');
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse' || mode === 'keyboard') return;
        clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => onChange(null), 220);
      }}
    >
      <Button
        type="button"
        ref={trigger}
        className={
          topbarTrigger
            ? 'icon-button'
            : 'canvas-node-tool canvas-node-action-tool desktop-node-tools-trigger'
        }
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          clearTimeout(leaveTimer.current);
          // 鼠标点击前已有 hover，首次点击不应立即把面板关掉。
          if (event.detail === 0) onChange('keyboard');
          else onChange(mode === 'click' ? null : 'click');
        }}
      >
        {topbarTrigger ? (
          <SlidersHorizontal size={16} aria-hidden="true" />
        ) : (
          <Layers size={16} aria-hidden="true" />
        )}
      </Button>
      {open && (
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-label={label}
          tabIndex={-1}
          className={topbarTrigger ? 'topbar-edit-tools-panel' : 'desktop-node-tools-panel'}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** 手机已经位于画布菜单中，只有桌面再收纳一层。 */
export function TopbarEditTools({
  mobile,
  commandPaletteOpen,
  triggerRef,
  children,
}: {
  mobile: boolean;
  commandPaletteOpen: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const [mode, setMode] = useState<NodeToolsMode>(null);
  // 点击命令或使用 Ctrl+K 时，先收起工具，避免两个弹层同时处理 Escape。
  useEffect(() => setMode(null), [mobile, commandPaletteOpen]);
  if (mobile) return children;
  return (
    <CanvasToolFlyout topbarTrigger={triggerRef} mode={mode} onChange={setMode}>
      {children}
    </CanvasToolFlyout>
  );
}
