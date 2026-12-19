import type { MidjourneyParameters } from '@multimodal-canvas/domain';
import { Popover } from 'antd';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';

import {
  MidjourneyAdjuster,
  midjourneyPersonalizationNotice,
  midjourneySummary,
} from '../workspace/MidjourneyAdjuster';
import { HOME_ASPECT_RATIOS, HOME_RATIO_META } from './home-templates';

export type HomeComposerMidjourneyPopoverProps = {
  value: MidjourneyParameters;
  prompt: string;
  aspectRatio?: string;
  disabled?: boolean;
  onAspectRatioChange?: (ratio: string) => void;
  onChange: (next: MidjourneyParameters) => void;
};

/** 首页与制图工作台复用的 Midjourney 参数悬浮卡片（--ar 比例 + S / W / C / P + 模式 + 画质）。 */
export function HomeComposerMidjourneyPopover({
  value,
  prompt,
  aspectRatio,
  disabled = false,
  onAspectRatioChange,
  onChange,
}: HomeComposerMidjourneyPopoverProps) {
  const [open, setOpen] = useState(false);
  const hasProfile = Boolean(value.profile?.trim());
  const hasCustomValues = Object.keys(value).length > 0;
  const notice = midjourneyPersonalizationNotice(prompt, value);
  const ratioPrefix = aspectRatio ? `${aspectRatio} · ` : '';
  const summaryText = `MJ · ${ratioPrefix}${midjourneySummary(value)}${hasProfile ? ' · P' : ''}`;

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={['click']}
      placement="topLeft"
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
          {aspectRatio && onAspectRatioChange && (
            <div className="mc-home-mj-ratio-section" role="group" aria-label="画面比例">
              <div className="mc-home-mj-ratio-head">
                <span>画面比例（--ar）</span>
                <strong>{aspectRatio}</strong>
              </div>
              <div className="mc-home-mj-ratio-grid">
                {HOME_ASPECT_RATIOS.map((ratio) => {
                  const meta = HOME_RATIO_META[ratio];
                  const active = aspectRatio === ratio;
                  return (
                    <button
                      key={ratio}
                      type="button"
                      className={`mc-home-mj-ratio-item${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => onAspectRatioChange(ratio)}
                    >
                      <span className="mc-home-ratio-box-wrap" aria-hidden="true">
                        <span
                          className="mc-home-ratio-box"
                          style={{ width: meta.w, height: meta.h }}
                        />
                      </span>
                      <strong>{ratio}</strong>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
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
        className={`mc-home-tool-btn is-mj mc-home-mj-trigger${open ? ' is-open' : ''}${hasCustomValues ? ' is-active' : ''}`}
        aria-label="调整 Midjourney 参数"
        aria-expanded={open}
        title="调整 Midjourney 比例（--ar）、S / W / C / P、模式与画质"
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span className="mc-home-mj-trigger-text">{summaryText}</span>
      </button>
    </Popover>
  );
}
