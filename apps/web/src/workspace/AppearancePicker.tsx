import { Check, Palette, Wallpaper } from 'lucide-react';
import { Popover, Switch, Tabs } from 'antd';
import { Button } from '@multimodal-canvas/ui';
import {
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import './AppearancePicker.css';

import type { CanvasBackground } from '../app-contract-utils';
import type { AccountMenuAction } from '../navigation/AccountMenu';
import { CanvasBackgroundImageControl } from './CanvasBackgroundImage';
import {
  CANVAS_EXPOSURE_LIMIT,
  useWorkspacePreferences,
  type CanvasTheme,
} from '../state/workspace-preferences';
import {
  CANVAS_EDGE_PREVIEW_VIEW_BOX,
  canvasEdgeAppearanceDefaults,
  canvasEdgePreviewPath,
  type CanvasEdgeEffect,
  type CanvasEdgeEffectMode,
  type CanvasEdgePathStyle,
} from './canvas-edge-appearance';
import { CanvasEdgeEffectOverlay } from './CanvasEdgeEffectOverlay';

/** 界面主题选项，顶栏与底部胶囊共用。 */
export const appearanceThemeOptions: Array<{ value: CanvasTheme; label: string }> = [
  { value: 'eye-care', label: '护眼' },
  { value: 'light', label: '明亮' },
  { value: 'dark', label: '深色' },
  { value: 'gray', label: '灰色' },
  { value: 'sepia', label: '暖白' },
  { value: 'contrast', label: '高对比' },
];

/** 画布背景选项，顶栏与底部胶囊共用。 */
export const appearanceBackgroundOptions: Array<{ value: CanvasBackground; label: string }> = [
  { value: 'dots', label: '点' },
  { value: 'lines', label: '线条' },
  { value: 'cross', label: '十字' },
  { value: 'blank', label: '空白' },
];

/** 连接线路径形态选项；与特效互不影响，使用短标签保持外观面板紧凑。 */
export const appearanceEdgePathOptions: Array<{
  value: CanvasEdgePathStyle;
  label: string;
  description: string;
}> = [
  { value: 'bezier', label: '标准曲线', description: '当前贝塞尔形态' },
  { value: 'smoothstep', label: '圆角折线', description: '圆润转角' },
  { value: 'straight', label: '直线', description: '两端直连' },
];

/** 连接线动态特效选项；`none` 保留基础路径完全静止。 */
export const appearanceEdgeEffectOptions: Array<{
  value: CanvasEdgeEffect;
  label: string;
  description: string;
}> = [
  { value: 'meteor', label: '流星鎏光', description: '整条线一束光' },
  { value: 'marching', label: '虚线行进', description: '虚线沿向移动' },
  { value: 'breathe', label: '呼吸脉冲', description: '亮度起伏' },
  { value: 'none', label: '无特效', description: '完全静止' },
];

/**
 * 连接线小预览：与画布共用路径求解和特效组件，预览即最终形态。
 * @param props.pathStyle 路径形态。
 * @param props.effect 动态特效。
 * @returns 固定视框内的预览路径。
 */
function CanvasEdgePreview({
  pathStyle,
  effect,
}: {
  pathStyle: CanvasEdgePathStyle;
  effect: CanvasEdgeEffect;
}) {
  const path = canvasEdgePreviewPath(pathStyle);
  return (
    <svg
      className="appearance-edge-preview"
      viewBox={CANVAS_EDGE_PREVIEW_VIEW_BOX}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d={path}
        className={`canvas-flow-edge-path${
          effect === 'marching' ? ' canvas-edge-effect-marching' : ''
        }`}
        fill="none"
      />
      <CanvasEdgeEffectOverlay path={path} effect={effect} />
    </svg>
  );
}

/** 主题与设置面板共用的界面曝光调节，0 为原始配色。 */
export function ThemeExposureControl() {
  const exposure = useWorkspacePreferences((state) => state.canvasExposure);
  const setExposure = useWorkspacePreferences((state) => state.setCanvasExposure);
  const display = `${exposure > 0 ? '+' : ''}${exposure}%`;
  return (
    <div className="theme-exposure">
      <label>
        <span>主题曝光</span>
        <input
          type="range"
          min={-CANVAS_EXPOSURE_LIMIT}
          max={CANVAS_EXPOSURE_LIMIT}
          value={exposure}
          aria-valuetext={display}
          onChange={(event) => setExposure(event.currentTarget.valueAsNumber)}
        />
      </label>
      <span>{display}</span>
      <button
        type="button"
        aria-label="重置主题曝光"
        disabled={exposure === 0}
        onClick={() => setExposure(0)}
      >
        重置
      </button>
    </div>
  );
}

/** 外观设置的受控值与回调；关闭面板不会重置设置。 */
type AppearanceValues = {
  canvasTheme: CanvasTheme;
  onThemeChange: (theme: CanvasTheme) => void;
  canvasBackground: CanvasBackground;
  onBackgroundChange: (background: CanvasBackground) => void;
};

/** 连线特效触发时机选项；默认仅在聚焦/选中节点时显示特效，降低浏览器常态开销。 */
export const appearanceEdgeEffectModeOptions: Array<{
  value: CanvasEdgeEffectMode;
  label: string;
}> = [
  { value: 'focus', label: '仅聚焦节点' },
  { value: 'always', label: '始终显示' },
  { value: 'off', label: '关闭特效' },
];

type AppearancePickerProps = AppearanceValues & {
  canvasEdgePathStyle?: CanvasEdgePathStyle;
  onEdgePathStyleChange?: (pathStyle: CanvasEdgePathStyle) => void;
  canvasEdgeEffect?: CanvasEdgeEffect;
  onEdgeEffectChange?: (effect: CanvasEdgeEffect) => void;
  canvasEdgeEffectMode?: CanvasEdgeEffectMode;
  onEdgeEffectModeChange?: (mode: CanvasEdgeEffectMode) => void;
  canvasShowEdges?: boolean;
  onShowEdgesChange?: (visible: boolean) => void;
  /** 顶栏向下展开，底部胶囊向上展开。 */
  placement: 'top' | 'bottom';
  /** 底部胶囊使用圆形工具按钮。 */
  compact?: boolean;
};

/** 用目标主题的真实画布、节点、文字和连线色做缩略图，不修改当前主题。 */
function ThemeSample({ theme }: { theme: CanvasTheme }) {
  return (
    <svg
      className="appearance-theme-sample"
      data-theme={theme}
      viewBox="0 0 68 32"
      aria-hidden="true"
    >
      <path d="M27 11C36 11 32 21 41 21" stroke="var(--mc-accent)" strokeWidth="2" fill="none" />
      <rect
        x="5"
        y="5"
        width="22"
        height="13"
        rx="3"
        fill="var(--mc-surface)"
        stroke="var(--mc-border-strong)"
      />
      <path d="M10 10h12m-12 4h7" stroke="var(--mc-text)" strokeLinecap="round" strokeWidth="1.5" />
      <rect x="41" y="14" width="22" height="13" rx="3" fill="var(--mc-accent)" />
    </svg>
  );
}

type AppearanceSection = 'theme' | 'background';

function choicesFor(section: AppearanceSection, props: AppearanceValues, inMenu: boolean) {
  function choice<T extends CanvasTheme | CanvasBackground>(
    value: T,
    label: string,
    sample: ReactNode,
    current: T,
    select: (value: T) => void,
  ) {
    const checked = value === current;
    return {
      key: value,
      checked,
      label: (
        <span className="appearance-choice">
          {sample}
          <span>{label}</span>
          {checked && <Check size={16} strokeWidth={2.5} aria-hidden="true" />}
        </span>
      ),
      onSelect: () => select(value),
    };
  }
  return section === 'theme'
    ? appearanceThemeOptions.map(({ value, label }) =>
        choice(value, label, <ThemeSample theme={value} />, props.canvasTheme, props.onThemeChange),
      )
    : appearanceBackgroundOptions.map(({ value, label }) =>
        choice(
          value,
          inMenu && value === 'blank' ? '纯色' : label,
          <span className={`appearance-pattern is-${value}`} aria-hidden="true" />,
          props.canvasBackground,
          props.onBackgroundChange,
        ),
      );
}

/** 账户下拉默认会在 Tab 时关闭。允许先进入曝光或图片控件，再离开菜单。 */
function handleCardKey(event: KeyboardEvent<HTMLElement>) {
  const card = event.currentTarget;
  const target = event.target as HTMLElement;
  if (event.key === 'Tab') {
    const controls = Array.from(
      card.querySelectorAll<HTMLElement>('button:enabled, input[type="range"]:enabled'),
    );
    const index = controls.indexOf(target);
    const next = event.shiftKey
      ? index === 0
        ? (card.querySelector<HTMLElement>('[aria-checked="true"]') ??
          card.querySelector<HTMLElement>('[role="menuitemradio"]'))
        : controls[index - 1]
      : controls[index + 1];
    if (next) {
      event.preventDefault();
      event.stopPropagation();
      next.focus();
    }
  } else if (event.key !== 'Escape' && target.closest('.appearance-card-footer')) {
    event.stopPropagation();
  }
}

function AppearanceSectionCard({
  section,
  values,
  children,
}: {
  section: AppearanceSection;
  values: AppearanceValues;
  children?: ReactNode;
}) {
  const title = section === 'theme' ? '界面主题' : '画布背景';
  return (
    <section
      role="group"
      aria-label={title}
      className={`appearance-choices is-${section}${children ? ' is-flyout' : ''}`}
      onKeyDown={children ? handleCardKey : undefined}
    >
      {children && <h3>{title}</h3>}
      {children ?? (
        <div className="appearance-choice-list">
          {choicesFor(section, values, false).map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={item.checked}
              onClick={item.onSelect}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
      <div className="appearance-card-footer">
        {section === 'theme' ? (
          <ThemeExposureControl />
        ) : (
          <CanvasBackgroundImageControl
            canvasBackground={values.canvasBackground}
            onBackgroundChange={values.onBackgroundChange}
          />
        )}
      </div>
    </section>
  );
}

export function appearanceMenuActions(values: AppearanceValues): AccountMenuAction[] {
  return (['theme', 'background'] as const).map((section) => ({
    key: section,
    label: section === 'theme' ? '切换主题' : '画布背景',
    icon:
      section === 'theme' ? (
        <Palette size={15} aria-hidden="true" />
      ) : (
        <Wallpaper size={15} aria-hidden="true" />
      ),
    choices: {
      items: choicesFor(section, values, true),
      render: (list) => (
        <AppearanceSectionCard section={section} values={values}>
          {list}
        </AppearanceSectionCard>
      ),
    },
  }));
}

/**
 * 主题、画布背景和连接线样式的合并入口。悬停或点击后弹出卡片，三组内容用 Tab 切换。
 */
export function AppearancePicker({
  canvasTheme,
  onThemeChange,
  canvasBackground,
  onBackgroundChange,
  canvasEdgePathStyle = canvasEdgeAppearanceDefaults.pathStyle,
  onEdgePathStyleChange,
  canvasEdgeEffect = canvasEdgeAppearanceDefaults.effect,
  onEdgeEffectChange,
  canvasEdgeEffectMode = 'focus',
  onEdgeEffectModeChange,
  canvasShowEdges = true,
  onShowEdgesChange,
  placement,
  compact = false,
}: AppearancePickerProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'theme' | 'background' | 'edge'>('theme');
  const themeLabel =
    appearanceThemeOptions.find((option) => option.value === canvasTheme)?.label ?? '主题';
  const backgroundLabel =
    canvasBackground === 'image'
      ? '图片'
      : (appearanceBackgroundOptions.find((option) => option.value === canvasBackground)?.label ??
        '背景');

  const stopCanvasEvent = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  const content = (
    <>
      {activeTab !== 'edge' && (
        <AppearanceSectionCard
          section={activeTab}
          values={{ canvasTheme, onThemeChange, canvasBackground, onBackgroundChange }}
        />
      )}
      {activeTab === 'edge' ? (
        <section className="appearance-edge-tab">
          <section className="appearance-card-group" role="group" aria-label="连线显示开关">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div>
                <h3 className="appearance-card-label" style={{ margin: 0 }}>
                  显示连线
                </h3>
                <small style={{ color: 'var(--mc-text-muted)', fontSize: 11 }}>
                  隐藏不影响实际连接与运行，大画布更流畅
                </small>
              </div>
              <Switch
                size="small"
                checked={canvasShowEdges}
                aria-label="显示画布连线"
                onChange={(checked) => onShowEdgesChange?.(checked)}
              />
            </div>
          </section>
          <section
            className="appearance-card-group"
            role="group"
            aria-label="连线特效触发方式"
            style={canvasShowEdges ? undefined : { opacity: 0.5 }}
          >
            <h3 className="appearance-card-label">特效触发</h3>
            <small
              style={{
                display: 'block',
                color: 'var(--mc-text-muted)',
                fontSize: 11,
                marginBottom: 6,
              }}
            >
              默认仅在选中/聚焦节点时显示连线特效，显著降低渲染消耗
            </small>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {appearanceEdgeEffectModeOptions.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  variant={canvasEdgeEffectMode === option.value ? 'default' : 'ghost'}
                  size="sm"
                  aria-pressed={canvasEdgeEffectMode === option.value}
                  data-edge-effect-mode={option.value}
                  onPointerDown={stopCanvasEvent}
                  onClick={(event) => {
                    event.stopPropagation();
                    onEdgeEffectModeChange?.(option.value);
                  }}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </section>
          <section
            className="appearance-card-group"
            role="group"
            aria-label="连接线路径"
            style={canvasShowEdges ? undefined : { opacity: 0.5 }}
          >
            <h3 className="appearance-card-label">路径形态</h3>
            <div className="appearance-edge-options">
              {appearanceEdgePathOptions.map((option) => (
                <Button
                  variant="ghost"
                  type="button"
                  className="appearance-edge-option"
                  key={option.value}
                  data-edge-path-style={option.value}
                  aria-pressed={canvasEdgePathStyle === option.value}
                  title={`${option.label}：${option.description}`}
                  onPointerDown={stopCanvasEvent}
                  onClick={(event) => {
                    event.stopPropagation();
                    onEdgePathStyleChange?.(option.value);
                  }}
                >
                  <CanvasEdgePreview pathStyle={option.value} effect={canvasEdgeEffect} />
                  <span className="appearance-edge-option-label">
                    <strong>{option.label}</strong>
                    <small>{option.description}</small>
                  </span>
                  {canvasEdgePathStyle === option.value ? (
                    <Check className="appearance-edge-option-check" size={14} aria-hidden="true" />
                  ) : null}
                </Button>
              ))}
            </div>
          </section>
          <section className="appearance-card-group" role="group" aria-label="连接线特效">
            <h3 className="appearance-card-label">动态特效</h3>
            <div className="appearance-edge-options">
              {appearanceEdgeEffectOptions.map((option) => (
                <Button
                  variant="ghost"
                  type="button"
                  className="appearance-edge-option"
                  key={option.value}
                  data-edge-effect={option.value}
                  aria-pressed={canvasEdgeEffect === option.value}
                  title={`${option.label}：${option.description}`}
                  onPointerDown={stopCanvasEvent}
                  onClick={(event) => {
                    event.stopPropagation();
                    onEdgeEffectChange?.(option.value);
                  }}
                >
                  <CanvasEdgePreview pathStyle={canvasEdgePathStyle} effect={option.value} />
                  <span className="appearance-edge-option-label">
                    <strong>{option.label}</strong>
                    <small>{option.description}</small>
                  </span>
                  {canvasEdgeEffect === option.value ? (
                    <Check className="appearance-edge-option-check" size={14} aria-hidden="true" />
                  ) : null}
                </Button>
              ))}
            </div>
          </section>
          <section className="appearance-card-group" role="group" aria-label="连接线组合预览">
            <h3 className="appearance-card-label">最终效果</h3>
            <div className="appearance-edge-combined">
              <CanvasEdgePreview pathStyle={canvasEdgePathStyle} effect={canvasEdgeEffect} />
            </div>
          </section>
        </section>
      ) : null}
    </>
  );

  return (
    <div className={`appearance-control${compact ? ' is-compact' : ''}`} data-placement={placement}>
      <Popover
        trigger={['hover', 'click']}
        open={open}
        onOpenChange={setOpen}
        placement={placement === 'top' ? 'topRight' : 'bottomRight'}
        mouseEnterDelay={0}
        mouseLeaveDelay={0.14}
        destroyOnHidden
        getPopupContainer={(trigger) =>
          trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
        }
        classNames={{ root: 'appearance-antd-popover' }}
        styles={{ root: { pointerEvents: 'auto' } }}
        content={
          <div
            role="dialog"
            aria-label="主题、画布背景与连接线"
            onPointerDown={stopCanvasEvent}
            onClick={(event) => event.stopPropagation()}
          >
            <Tabs
              activeKey={activeTab}
              onChange={(key) => setActiveTab(key as typeof activeTab)}
              tabPlacement="top"
              aria-label="画布外观设置"
              size="small"
              items={[
                { key: 'theme', label: '主题', children: activeTab === 'theme' ? content : null },
                {
                  key: 'background',
                  label: '背景',
                  children: activeTab === 'background' ? content : null,
                },
                { key: 'edge', label: '连接', children: activeTab === 'edge' ? content : null },
              ]}
            />
          </div>
        }
      >
        <Button
          type="button"
          variant="ghost"
          className={
            compact
              ? 'canvas-node-tool canvas-node-action-tool appearance-trigger'
              : 'appearance-trigger'
          }
          aria-label="外观"
          aria-expanded={open}
          aria-haspopup="dialog"
          title={`主题 ${themeLabel} · 背景 ${backgroundLabel}`}
          onPointerDown={stopCanvasEvent}
          onClick={(event) => {
            event.stopPropagation();
            setOpen(true);
          }}
        >
          <Palette size={compact ? 16 : 15} aria-hidden="true" />
          {compact ? null : <span>外观</span>}
        </Button>
      </Popover>
    </div>
  );
}
