import type { MidjourneyParameters } from '@multimodal-canvas/domain';
import type { CSSProperties } from 'react';
import './MidjourneyAdjuster.css';

const sliders = [
  { field: 'stylize', label: '风格化程度', short: 'S', max: 1000, initial: 100 },
  { field: 'weird', label: '怪异度', short: 'W', max: 3000, initial: 0 },
  { field: 'chaos', label: '多样性', short: 'C', max: 100, initial: 0 },
] as const;
const modes = ['标准', '原始', '高清', '草稿'] as const;

function readSettings(value: unknown): MidjourneyParameters {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as MidjourneyParameters)
    : {};
}

export function midjourneySummary(value: unknown) {
  const settings = readSettings(value);
  return sliders
    .map(({ field, short, initial }) => `${short}${settings[field] ?? initial}`)
    .join(' · ');
}

type Props = {
  value: unknown;
  disabled: boolean;
  onChange: (value: MidjourneyParameters) => void;
};

/** 生成参数卡片统一处理比例。旧版隐藏字段随原值保留。 */
export function MidjourneyAdjuster({ value, disabled, onChange }: Props) {
  const settings = readSettings(value);
  const activeModes = [
    settings.raw === true && '原始',
    settings.resolution === 'hd' && '高清',
    settings.draft === true && '草稿',
  ].filter(Boolean);
  const mode = activeModes.length === 1 ? activeModes[0] : '标准';
  function selectMode(selected: (typeof modes)[number]) {
    const next = { ...settings };
    delete next.raw;
    delete next.resolution;
    delete next.draft;
    if (selected === '原始') next.raw = true;
    if (selected === '高清') next.resolution = 'hd';
    if (selected === '草稿') next.draft = true;
    onChange(next);
  }
  return (
    <div
      className="mj-adjuster"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') event.stopPropagation();
      }}
    >
      <fieldset disabled={disabled} className="mj-advanced">
        <legend>高级设置</legend>
        <label className="mj-row">
          <span>个性化风格</span>
          <input
            type="text"
            aria-label="个性化风格 P 值"
            placeholder="P 值"
            value={settings.profile ?? ''}
            onChange={(event) => {
              const next = { ...settings };
              if (event.target.value) next.profile = event.target.value;
              else delete next.profile;
              onChange(next);
            }}
          />
        </label>
        {sliders.map(({ field, label, max, initial }) => (
          <div className="mj-row mj-slider" key={field}>
            <span>{label}</span>
            <input
              type="number"
              aria-label={`${label}数值`}
              inputMode="numeric"
              min={0}
              max={max}
              step={1}
              value={settings[field] ?? ''}
              placeholder={String(initial)}
              onChange={({ currentTarget }) => {
                if (!currentTarget.validity.valid) return;
                const next = { ...settings };
                if (currentTarget.value === '') delete next[field];
                else next[field] = currentTarget.valueAsNumber;
                onChange(next);
              }}
            />
            <input
              type="range"
              aria-label={label}
              min={0}
              max={max}
              step={1}
              value={settings[field] ?? initial}
              style={{ '--mj-progress': (settings[field] ?? initial) / max } as CSSProperties}
              onChange={(event) =>
                onChange({ ...settings, [field]: event.currentTarget.valueAsNumber })
              }
            />
          </div>
        ))}
        <div className="mj-row">
          <span>模式</span>
          <div className="mj-segments" role="group" aria-label="模式">
            {modes.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={mode === item}
                onClick={() => selectMode(item)}
              >
                {item}
              </button>
            ))}
          </div>
        </div>
        <div className="mj-row">
          <span>画质</span>
          <div className="mj-segments" role="group" aria-label="画质">
            {[0.25, 0.5, 1, 2].map((quality) => (
              <button
                key={quality}
                type="button"
                aria-pressed={(settings.quality ?? 1) === quality}
                onClick={() => onChange({ ...settings, quality })}
              >
                {quality}
              </button>
            ))}
          </div>
        </div>
      </fieldset>
    </div>
  );
}
