import type { MidjourneyParameters } from '@multimodal-canvas/domain';
import { useId, useRef, type CSSProperties } from 'react';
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

export function midjourneyPersonalizationNotice(prompt: string, value: unknown) {
  // 与 applyMidjourneyPrompt 的手写参数边界一致，仅用于显示来源。
  const flags = Array.from(prompt.matchAll(/(?:^|\s)--([a-z][a-z0-9-]*)(?=$|[\s=])/gi));
  let manualFlag: string | undefined;
  let manualNumeric = false;
  for (const [index, match] of flags.entries()) {
    const flag = match[1]!;
    if (!/^(?:p|profile|personalize)$/i.test(flag)) continue;
    manualFlag ??= `--${flag}`;
    const argument = prompt.slice(match.index! + match[0].length, flags[index + 1]?.index);
    manualNumeric ||= /^\s*(?:=\s*)?\d+\s*$/.test(argument);
  }

  const profile = readSettings(value).profile;
  const panelCode = typeof profile === 'string' ? profile.trim() : '';
  const panelNumeric = /^\d+$/.test(panelCode);
  const source = manualFlag
    ? `以提示词中的 ${manualFlag} 为准。${panelCode ? '生成时会跳过面板代码。' : ''}要取消个性化，请手动删除提示词中的个性化参数及其值${panelCode ? '，并清空面板代码' : ''}。`
    : undefined;
  const numericSource = manualNumeric
    ? panelNumeric
      ? '提示词和面板的个性化值都是纯数字'
      : '提示词中的个性化值是纯数字'
    : panelNumeric
      ? '面板的个性化值是纯数字'
      : undefined;
  const warning = numericSource
    ? `${numericSource}，请核对 MJ 个性化代码。风格化强度请用 --s。`
    : undefined;
  return source || warning ? { source, warning } : undefined;
}

type PersonalizationNotice = ReturnType<typeof midjourneyPersonalizationNotice>;

export function MidjourneyPersonalizationNotice({
  notice,
  id,
}: {
  notice: PersonalizationNotice;
  id?: string;
}) {
  if (!notice) return null;
  return (
    <div className="mj-personalization-notice" id={id} role="status">
      {notice.source && <p>{notice.source}</p>}
      {notice.warning && <p className="mj-personalization-warning">{notice.warning}</p>}
    </div>
  );
}

type Props = {
  value: unknown;
  personalizationNotice: PersonalizationNotice;
  disabled: boolean;
  onChange: (value: MidjourneyParameters) => void;
};

/** 生成参数卡片统一处理比例。旧版隐藏字段随原值保留。 */
export function MidjourneyAdjuster({ value, personalizationNotice, disabled, onChange }: Props) {
  const settings = readSettings(value);
  const profileId = useId();
  const profileInput = useRef<HTMLInputElement>(null);
  const profileHelpId = `${profileId}-help`;
  const profileNoticeId = `${profileId}-notice`;
  function updateProfile(profile: string) {
    const next = { ...settings };
    if (profile) next.profile = profile;
    else delete next.profile;
    onChange(next);
  }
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
        <div className="mj-row">
          <label htmlFor={profileId}>MJ 个性化代码（--p）</label>
          <div className="mj-profile-controls">
            <input
              id={profileId}
              ref={profileInput}
              type="text"
              aria-describedby={
                personalizationNotice ? `${profileHelpId} ${profileNoticeId}` : profileHelpId
              }
              placeholder="可留空"
              value={settings.profile ?? ''}
              onChange={(event) => updateProfile(event.currentTarget.value)}
            />
            {settings.profile && (
              <button
                type="button"
                onClick={() => {
                  updateProfile('');
                  profileInput.current?.focus();
                }}
              >
                清空面板代码
              </button>
            )}
          </div>
          <p className="mj-profile-help" id={profileHelpId}>
            可留空。只填代码，省略 --p。风格化强度请用 --s（风格化程度）。
          </p>
          <MidjourneyPersonalizationNotice notice={personalizationNotice} id={profileNoticeId} />
        </div>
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
