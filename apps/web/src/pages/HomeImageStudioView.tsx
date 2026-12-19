import type { CanvasDocument } from '@multimodal-canvas/domain';
import { Button } from '@multimodal-canvas/ui';
import { Alert, Select, Tooltip } from 'antd';
import {
  ArrowLeft,
  ArrowRight,
  FileText,
  ImagePlus,
  LayoutGrid,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Wand2,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState, type MouseEvent } from 'react';

import { useImeDraft } from '../ime';
import { AppLink, appPaths } from '../routing';
import { HomeGallery, type HomeGalleryState } from './HomeGallery';
import { HomeGenerationResults } from './HomeGenerationResults';
import {
  buildImageStudioCanvasDocument,
  HOME_ASPECT_RATIOS,
  HOME_STYLE_OPTIONS,
  type HomeImageStudioMode,
} from './home-templates';
import { modelSelectionKey, type HomeImageStudioController } from './use-home-image-studio';

const RESOLUTION_OPTIONS = ['', '1K', '2K', '4K'] as const;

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
    description: '上传临时参考图后直接调用模型精修，或建画布继续连线。',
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
  imageStudio?: HomeImageStudioController;
  busy?: boolean;
  onLaunchCanvas: (payload: { name: string; initialCanvas: CanvasDocument }) => void;
  onBackToStudio: () => void;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

/** 首页内嵌「制图工作台」：支持复用画布模型直接生成图片 + 上传临时参考图，也可一键建画布继续编排。 */
export function HomeImageStudioView({
  galleryState,
  imageStudio,
  busy = false,
  onLaunchCanvas,
  onBackToStudio,
  onNavigate,
}: HomeImageStudioViewProps) {
  const [mode, setMode] = useState<HomeImageStudioMode>('turnaround');
  const [prompt, setPrompt] = useState('');
  const [styleLabel, setStyleLabel] = useState<string>(HOME_STYLE_OPTIONS[0]);
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const [resolution, setResolution] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { bind: promptBinding } = useImeDraft<HTMLTextAreaElement>({
    value: prompt,
    onCommit: setPrompt,
  });

  const activeMeta = IMAGE_MODE_META[mode];
  const modelOptions = useMemo(
    () =>
      (imageStudio?.models ?? []).map((model) => ({
        value: modelSelectionKey(model),
        label: model.group ? `${model.name} · ${model.group}` : model.name,
        model,
      })),
    [imageStudio?.models],
  );

  const handleLaunchCanvas = () => {
    const initialCanvas = buildImageStudioCanvasDocument({
      mode,
      prompt: prompt.trim() || activeMeta.samplePrompt,
      aspectRatio,
      styleLabel,
    });
    const projectName = `制图 · ${activeMeta.label}`;
    onLaunchCanvas({ name: projectName, initialCanvas });
  };

  const handleDirectGenerate = () => {
    if (!imageStudio) return;
    void imageStudio.generateImage({
      prompt: prompt.trim() || activeMeta.samplePrompt,
      styleLabel,
      aspectRatio,
      resolution: resolution || undefined,
    });
  };

  return (
    <section className="mc-home-image-studio" aria-labelledby="mc-home-image-studio-title">
      <div className="mc-home-view-header">
        <div>
          <p className="mc-home-eyebrow">IMAGE STUDIO</p>
          <h1 id="mc-home-image-studio-title">制图工作台</h1>
          <p className="mc-home-view-lead">
            直接复用画布已获取的图片模型与上传链路，在工作台上传参考图并立即出图；也可一键建画布继续连线。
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

          {imageStudio && (
            <div className="mc-home-field">
              <span className="mc-home-field-head">
                <span className="mc-home-field-label">图片模型</span>
                <Tooltip title="刷新模型列表">
                  <button
                    type="button"
                    className="mc-home-inline-link"
                    disabled={imageStudio.modelsLoading}
                    onClick={imageStudio.refreshModels}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    刷新
                  </button>
                </Tooltip>
              </span>
              <Select
                className="mc-home-studio-model-select"
                aria-label="选择制图模型"
                showSearch
                optionFilterProp="label"
                loading={imageStudio.modelsLoading}
                value={imageStudio.selectedModelKey}
                placeholder={
                  imageStudio.modelsLoading
                    ? '正在读取模型目录…'
                    : imageStudio.modelsError
                      ? '模型加载失败'
                      : '暂无可用图片模型'
                }
                options={modelOptions}
                onChange={(val) => imageStudio.setSelectedModelKey(val)}
                optionRender={(option) => {
                  const model = option.data.model;
                  return (
                    <div className="mc-home-model-option">
                      <span className="mc-home-model-option-name">
                        {model.recommended && (
                          <Star size={11} aria-hidden="true" className="is-rec" />
                        )}
                        <span>{model.name}</span>
                      </span>
                      {model.group && (
                        <span className="mc-home-model-option-group">{model.group}</span>
                      )}
                    </div>
                  );
                }}
                notFoundContent={
                  <div className="mc-home-model-empty">
                    <span>{imageStudio.modelsError ?? '暂无可用图片模型'}</span>
                    <AppLink
                      to={appPaths.settings()}
                      onClick={(event) => onNavigate?.(appPaths.settings(), event)}
                    >
                      前往设置
                    </AppLink>
                  </div>
                }
              />
            </div>
          )}

          {imageStudio && (
            <div className="mc-home-field">
              <span className="mc-home-field-head">
                <span className="mc-home-field-label">临时参考文件</span>
                <button
                  type="button"
                  className="mc-home-inline-link"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Plus size={13} aria-hidden="true" />
                  上传临时参考文件
                </button>
              </span>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,audio/*,video/*,text/*,.md,.json"
                aria-label="选择制图临时参考文件"
                className="mc-home-hidden-file-input"
                onChange={(event) => {
                  const files = event.target.files;
                  if (files && files.length > 0) {
                    void imageStudio.uploadTempFiles(files);
                  }
                  event.target.value = '';
                }}
              />
              {imageStudio.tempFiles.length > 0 ? (
                <div className="mc-home-studio-temp-list">
                  {imageStudio.tempFiles.map((file) => (
                    <span
                      key={file.localId}
                      className={`mc-home-temp-file-chip is-${file.status}`}
                      title={file.error ?? file.name}
                    >
                      {file.previewUrl ? (
                        <img
                          src={file.previewUrl}
                          alt=""
                          className="mc-home-temp-file-thumb"
                          aria-hidden="true"
                        />
                      ) : (
                        <FileText size={13} aria-hidden="true" />
                      )}
                      <span className="mc-home-temp-file-name">{file.name}</span>
                      {file.status === 'uploading' && (
                        <span className="mc-home-temp-file-meta">
                          <Loader2 size={11} className="mc-home-spin" aria-hidden="true" />
                          {file.progress}%
                        </span>
                      )}
                      {file.status === 'error' && (
                        <span className="mc-home-temp-file-meta is-error">失败</span>
                      )}
                      <button
                        type="button"
                        aria-label={`移除参考文件 ${file.name}`}
                        onClick={() => imageStudio.removeTempFile(file.localId)}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mc-home-temp-empty">未上传参考图（纯文生图可直接提交）。</p>
              )}
            </div>
          )}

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

          {imageStudio && (
            <div className="mc-home-field">
              <span className="mc-home-field-label">分辨率</span>
              <div className="mc-home-chip-wrap" role="group" aria-label="分辨率">
                {RESOLUTION_OPTIONS.map((opt) => (
                  <button
                    key={opt || 'default'}
                    type="button"
                    className={`mc-home-chip${resolution === opt ? ' is-active' : ''}`}
                    aria-pressed={resolution === opt}
                    onClick={() => setResolution(opt)}
                  >
                    {opt || '默认'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {imageStudio?.submitError && (
            <Alert
              type="error"
              showIcon
              title={imageStudio.submitError}
              closable={{
                'aria-label': '关闭生成错误提示',
                onClose: imageStudio.clearSubmitError,
              }}
            />
          )}

          <div className="mc-home-studio-actions">
            {imageStudio && (
              <Button
                type="button"
                className="mc-home-primary-btn"
                disabled={imageStudio.submitting}
                onClick={handleDirectGenerate}
              >
                {imageStudio.submitting ? (
                  <Loader2 size={15} className="mc-home-spin" aria-hidden="true" />
                ) : (
                  <Sparkles size={15} aria-hidden="true" />
                )}
                <span>{imageStudio.submitting ? '正在提交生成…' : '直接生成图片'}</span>
              </Button>
            )}
            <Button
              type="button"
              className={imageStudio ? 'mc-home-ghost-btn' : 'mc-home-primary-btn'}
              disabled={busy}
              onClick={handleLaunchCanvas}
            >
              <span>{busy ? '正在创建画布…' : '创建出图画布并进入'}</span>
              <ArrowRight size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div className="mc-home-studio-side">
          {imageStudio && imageStudio.jobs.length > 0 && (
            <div className="mc-home-studio-gallery-card">
              <div className="mc-home-studio-gallery-head">
                <h2>本次生成结果</h2>
                <span>可点击「作为参考图」继续迭代</span>
              </div>
              <HomeGenerationResults
                jobs={imageStudio.jobs}
                onUseAsReference={(asset) => imageStudio.attachExistingAsset(asset)}
                onCancelJob={(runId) => void imageStudio.cancelJob(runId)}
                onRemoveJob={imageStudio.removeJob}
                onNavigate={onNavigate}
              />
            </div>
          )}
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
