import type { MidjourneyParameters } from '@multimodal-canvas/domain';
import { Popover } from 'antd';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';

import {
  MidjourneyAdjuster,
  midjourneyPersonalizationNotice,
  midjourneySummary,
} from '../workspace/MidjourneyAdjuster';

export type HomeComposerMidjourneyPopoverProps = {
  value: MidjourneyParameters;
  prompt: string;
  disabled?: boolean;
  onChange: (next: MidjourneyParameters) => void;
};

/** 首页与制图工作台复用的 Midjourney SWCP 参数悬浮卡片（S / W / C / P + 模式 + 画质）。 */
export function HomeComposerMidjourneyPopover({
  value,
  prompt,
  disabled = false,
  onChange,
}: HomeComposerMidjourneyPopoverProps) {
  const [open, setOpen] = useState(false);
  const hasProfile = Boolean(value.profile?.trim());
  const hasCustomValues = Object.keys(value).length > 0;
  const notice = midjourneyPersonalizationNotice(prompt, value);
  const summaryText = `MJ · ${midjourneySummary(value)}${hasProfile ? ' · P' : ''}`;

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={['click']}
      placement="top"
      destroyOnHidden
      styles={{ container: { padding: 0 } }}
      content={
        <div className="mc-home-mj-popover" role="region" aria-label="Midjourney 参数">
          <div className="mc-home-mj-popover-head">
            <strong>Midjourney 参数（S / W / C / P）</strong>
            {hasCustomValues && (
              <button
                type="button"
                className="mc-home-mj-reset-btn"
                disabled={disabled}
                onClick={() => onChange({})}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>重置</span>
              </button>
            )}
          </div>
          <MidjourneyAdjuster
            value={value}
            personalizationNotice={notice}
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      }
    >
      <button
        type="button"
        className={`mc-home-tool-btn is-mj${open ? ' is-open' : ''}${hasCustomValues ? ' is-active' : ''}`}
        aria-label="调整 Midjourney 参数"
        aria-expanded={open}
        title="调整 Midjourney S / W / C / P、模式与画质"
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span>{summaryText}</span>
      </button>
    </Popover>
  );
}
