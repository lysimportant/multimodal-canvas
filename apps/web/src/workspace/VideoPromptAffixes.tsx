import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Textarea,
} from '@multimodal-canvas/ui';
import { Tooltip } from 'antd';
import { PanelBottomDashed, PanelTopDashed } from 'lucide-react';
import { useRef, useState } from 'react';
import { isImeKeyboardEvent } from '../ime';
import './video-prompt-affixes.css';

const promptAffixes = {
  prefix: { label: '前置提示词', icon: PanelTopDashed },
  suffix: { label: '后置提示词', icon: PanelBottomDashed },
};

type PromptAffixSide = keyof typeof promptAffixes;

export function VideoPromptAffixes({
  prefix,
  suffix,
  disabled,
  onChange,
}: {
  prefix?: string;
  suffix?: string;
  disabled: boolean;
  onChange?: (side: PromptAffixSide, value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState<PromptAffixSide>();
  const [keyboardFocus, setKeyboardFocus] = useState<PromptAffixSide>();
  const [side, setSide] = useState<PromptAffixSide>('prefix');
  const [draft, setDraft] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const values = { prefix: prefix ?? '', suffix: suffix ?? '' };
  const { label } = promptAffixes[side];
  const editingDisabled = disabled || !onChange;

  return (
    <>
      {(['prefix', 'suffix'] as const).map((position) => {
        const { label, icon: Icon } = promptAffixes[position];
        const value = values[position];
        const hasContent = Boolean(value.trim());
        return (
          <Tooltip
            key={position}
            title={
              <>
                <strong>{label}</strong>
                <div className="video-prompt-affix-preview">
                  {hasContent ? value : '未设置 · 点击输入'}
                </div>
              </>
            }
            placement="top"
            open={!open && (keyboardFocus ?? hovered) === position}
            onOpenChange={(show) => {
              setHovered((current) =>
                show ? position : current === position ? undefined : current,
              );
            }}
            destroyOnHidden
          >
            <Button
              type="button"
              className="video-prompt-affix-trigger"
              aria-label={label}
              aria-haspopup="dialog"
              data-has-content={hasContent || undefined}
              data-affix-side={position}
              data-affix-state={hasContent ? 'filled' : 'empty'}
              disabled={editingDisabled}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible')) setKeyboardFocus(position);
              }}
              onBlur={() => setKeyboardFocus(undefined)}
              onPointerMove={() => {
                if (keyboardFocus) setKeyboardFocus(undefined);
              }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                opener.current = event.currentTarget;
                setHovered(undefined);
                setKeyboardFocus(undefined);
                setSide(position);
                setDraft(value);
                setOpen(true);
              }}
            >
              <Icon size={14} aria-hidden="true" />
              <span className="video-prompt-affix-label">{label}</span>
            </Button>
          </Tooltip>
        );
      })}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          ref={panel}
          className="video-prompt-affix-dialog nodrag nopan nowheel"
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            if (active === panel.current || !panel.current?.contains(active)) {
              textarea.current?.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (isImeKeyboardEvent(event)) event.preventDefault();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
          onPaste={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Tab') return;
            event.stopPropagation();
            // Escape 只关闭当前窗口，其他按键保留文本域的原生编辑行为。
            if (event.key === 'Escape' && !isImeKeyboardEvent(event)) {
              event.preventDefault();
              setOpen(false);
            }
          }}
        >
          <div className="video-prompt-affix-editor">
            <DialogTitle>{label}</DialogTitle>
            <Textarea
              ref={textarea}
              aria-label={label}
              placeholder={`粘贴或输入${label}…`}
              rows={6}
              value={draft}
              readOnly={editingDisabled}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <div className="video-prompt-affix-actions">
              <Button
                type="button"
                variant="ghost"
                className="video-prompt-affix-clear"
                disabled={editingDisabled || !draft}
                onClick={() => {
                  setDraft('');
                  textarea.current?.focus({ preventScroll: true });
                }}
              >
                清空
              </Button>
              <DialogClose>取消</DialogClose>
              <Button
                type="button"
                variant="default"
                disabled={editingDisabled}
                onClick={() => {
                  if (draft !== values[side]) onChange?.(side, draft);
                  setOpen(false);
                }}
              >
                保存
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
