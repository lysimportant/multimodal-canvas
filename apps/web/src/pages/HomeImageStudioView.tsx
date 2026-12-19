import type { CanvasDocument } from '@multimodal-canvas/domain';
import { Button } from '@multimodal-canvas/ui';
import { ArrowLeft, ArrowRight, ImagePlus, LayoutGrid, Sparkles, Wand2 } from 'lucide-react';
import { useState } from 'react';

import { useImeDraft } from '../ime';
import { HomeGallery, type HomeGalleryState } from './HomeGallery';
import {
  buildImageStudioCanvasDocument,
  HOME_ASPECT_RATIOS,
  HOME_STYLE_OPTIONS,
  type HomeImageStudioMode,
} from './home-templates';

const IMAGE_MODE_META: Record<
  HomeImageStudioMode,
  { label: string; description: string; samplePrompt: string }
> = {
  t2i: {
    label: '文生图',
    description: '从文字描述直接构建单张高清画面或关键帧。',
    samplePrompt: '黄昏雨后的青石巷弄，暖黄灯笼倒映在积水路面，电影级侧逆光，无文字无水印。',
  },
  edit: {
    label: '图生图编辑',
    description: '预置「待编辑原图 → 图片编辑」连线，进入画布替换原图即可精修。',
    samplePrompt: '保持原图人物面部骨相与姿态不变，将背景光线改为冷色月光并增加细雨氛围。',
  },
  turnaround: {
    label: '角色三视图',
    description: '16:9 纯白底左中右协调取景（胸像 / 肩线穿着 / 完整背面）。',
    samplePrompt:
      '16:9 纯白背景（#FFFFFF）三栏人物参考页：左正面平视胸像，中肩线水平裁切正面穿着（无头颈），右完整正后方全身，同尺度水平对齐，无标签无边框。',
  },
  emptyScene: {
    label: '平视空场单视角',
    description: '生成几何合理、无人物的 16:9 单视角空场母版，供分镜和视频直连。',
    samplePrompt:
      '16:9 平视单视角无人物空场图：极简现代客厅，左侧落地窗引入柔和午后阳光，右侧浅灰沙发与原木茶几，透视自然无拼图分割线。',
  },
};

export type HomeImageStudioViewProps = {
  galleryState: HomeGalleryState;
  busy?: boolean;
  onLaunchCanvas: (payload: { name: string; initialCanvas: CanvasDocument }) => void;
  onBackToStudio: () => void;
};

/** 首页内嵌「制图工作台」：不直接触发付费生成，确认后创建预置画布并进入编辑器。 */
export function HomeImageStudioView({
  galleryState,
  busy = false,
  onLaunchCanvas,
  onBackToStudio,
}: HomeImageStudioViewProps) {
  const [mode, setMode] = useState<HomeImageStudioMode>('turnaround');
  const [prompt, setPrompt] = useState('');
  const [styleLabel, setStyleLabel] = useState<string>(HOME_STYLE_OPTIONS[0]);
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const { bind: promptBinding } = useImeDraft<HTMLTextAreaElement>({
    value: prompt,
    onCommit: setPrompt,
  });

  const activeMeta = IMAGE_MODE_META[mode];

  const handleSubmit = () => {
    const initialCanvas = buildImageStudioCanvasDocument({
      mode,
      prompt: prompt.trim() || activeMeta.samplePrompt,
      aspectRatio,
      styleLabel,
    });
    const projectName = `制图 · ${activeMeta.label}`;
    onLaunchCanvas({ name: projectName, initialCanvas });
  };

  return (
    <section className="mc-home-image-studio" aria-labelledby="mc-home-image-studio-title">
      <div className="mc-home-view-header">
        <div>
          <p className="mc-home-eyebrow">IMAGE STUDIO</p>
          <h1 id="mc-home-image-studio-title">制图工作台</h1>
          <p className="mc-home-view-lead">
            选好出图模式、画幅与提示词，一键建好画布节点并进入自由画布继续连线（进入后手动点击生成，不自动扣费）。
          </p>
        </div>
        <Button type="button" className="mc-home-ghost-btn" onClick={onBackToStudio}>
          <ArrowLeft size={15} aria-hidden="true" />
          返回工作台
        </Button>
      </div>

      <div className="mc-home-image-studio-grid">
        <div className="mc-home-studio-panel">
          <div className="mc-home-mode-grid" role="group" aria-label="制图模式">
            {(Object.keys(IMAGE_MODE_META) as HomeImageStudioMode[]).map((key) => {
              const item = IMAGE_MODE_META[key];
              const active = mode === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={`mc-home-mode-pill${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => setMode(key)}
                >
                  {key === 'edit' ? (
                    <Wand2 size={14} aria-hidden="true" />
                  ) : key === 'turnaround' ? (
                    <LayoutGrid size={14} aria-hidden="true" />
                  ) : (
                    <ImagePlus size={14} aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          <p className="mc-home-panel-hint">{activeMeta.description}</p>

          <label className="mc-home-field">
            <span className="mc-home-field-head">
              <span>画面提示词</span>
              <button
                type="button"
                className="mc-home-inline-link"
                onClick={() => setPrompt(activeMeta.samplePrompt)}
              >
                <Sparkles size={13} aria-hidden="true" />
                填入示例
              </button>
            </span>
            <textarea
              rows={5}
              className="mc-home-textarea"
              placeholder={activeMeta.samplePrompt}
              {...promptBinding}
            />
          </label>

          <div className="mc-home-field">
            <span className="mc-home-field-label">风格预设</span>
            <div className="mc-home-chip-wrap" role="group" aria-label="风格预设">
              {HOME_STYLE_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`mc-home-chip${styleLabel === option ? ' is-active' : ''}`}
                  aria-pressed={styleLabel === option}
                  onClick={() => setStyleLabel(option)}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>

          <div className="mc-home-field">
            <span className="mc-home-field-label">画幅比例</span>
            <div className="mc-home-chip-wrap" role="group" aria-label="画幅比例">
              {HOME_ASPECT_RATIOS.map((ratio) => (
                <button
                  key={ratio}
                  type="button"
                  className={`mc-home-chip${aspectRatio === ratio ? ' is-active' : ''}`}
                  aria-pressed={aspectRatio === ratio}
                  onClick={() => setAspectRatio(ratio)}
                >
                  {ratio}
                </button>
              ))}
            </div>
          </div>

          <Button
            type="button"
            className="mc-home-primary-btn"
            disabled={busy}
            onClick={handleSubmit}
          >
            <span>{busy ? '正在创建画布…' : '创建出图画布并进入'}</span>
            <ArrowRight size={15} aria-hidden="true" />
          </Button>
        </div>

        <div className="mc-home-studio-side">
          <div className="mc-home-studio-gallery-card">
            <div className="mc-home-studio-gallery-head">
              <h2>近期出图与参考</h2>
              <span>满意的图可在画布内复用固定版本</span>
            </div>
            <HomeGallery state={galleryState} />
          </div>
        </div>
      </div>
    </section>
  );
}
