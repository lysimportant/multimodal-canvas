import { isMidjourneyModel, type MidjourneyParameters } from '@multimodal-canvas/domain';
import { Button } from '@multimodal-canvas/ui';
import { Alert, Dropdown, Popover, Tooltip } from 'antd';
import {
  ArrowLeft,
  ArrowUp,
  Check,
  FileText,
  ImagePlus,
  Images,
  LayoutGrid,
  Loader2,
  Palette,
  Plus,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState, type MouseEvent } from 'react';

import { useImeDraft } from '../ime';
import { HomeComposerAssetPopover } from './HomeComposerAssetPopover';
import { HomeComposerMidjourneyPopover } from './HomeComposerMidjourneyPopover';
import { HomeComposerModelPopover } from './HomeComposerModelPopover';
import { HomeGallery, type HomeGalleryState } from './HomeGallery';
import { HomeGenerationResults } from './HomeGenerationResults';
import {
  HOME_ASPECT_RATIOS,
  HOME_RATIO_META,
  HOME_RESOLUTION_META,
  HOME_STYLE_OPTIONS,
  type HomeImageStudioMode,
} from './home-templates';
import type { HomeImageStudioController } from './use-home-image-studio';

const IMAGE_MODE_META: Record<
  HomeImageStudioMode,
  {
    label: string;
    description: string;
    placeholder: string;
    samplePrompt: string;
    directive: string;
  }
> = {
  mjSingle: {
    label: 'MJ 单图直出',
    description: '内置旗舰版 MJ 3D 国漫白玉 CG 配方，专为 Midjourney 单图直出优化，无需进入画布。',
    placeholder:
      '输入角色、穿搭或画面想法，例如：黑茶色长发少女，奶白露肩毛衣与淡紫雪纺短裙，柔润鹅蛋脸…',
    samplePrompt:
      'Stylized 3D Chinese anime game CG illustration, donghua art, three-quarter portrait of a sweet youthful Chinese heroine, serene gaze. Soft rounded oval East Asian face, short midface, full cheeks, rounded chin, petite nose, clear dark-tea brown eyes, coral petal lips. Translucent snow-white Dehua porcelain and white-jade skin, uniformly ultra-fair across face, neck, shoulders, hands, and legs, faint peach-blossom blush. Sleek silky long dark-tea brown hair, wispy bangs, pearl choker. Fine plush cream-lilac off-shoulder angora sweater, clasped hands, layered lilac-white chiffon mini skirt, knit socks. Bright high-key white glow, blurred lilac-white foreground sparkle haze, milky-white mist bokeh --no photorealistic, cosplay, pores, freckles, moles, tan, bronze, caucasian, pixar, doll',
    directive:
      'Stylized 3D Chinese anime game CG illustration, donghua character art, {{input}}, translucent snow-white Dehua porcelain and white-jade skin uniformly ultra-fair across face, slender neck, shoulders, delicate hands, and legs, faint peach-blossom blush, bright high-key dreamy white glow, soft pearlescent bloom, dreamy pastel mist bokeh --no photorealistic, cosplay, pores, freckles, moles, tan, bronze, caucasian, pixar, doll',
  },
  t2i: {
    label: '文生图',
    description: '从文字描述直接构建单张高清画面或关键帧。',
    placeholder: '描述画面主体、环境光影与氛围，例如：黄昏雨后的青石巷弄，暖黄灯笼倒映积水…',
    samplePrompt: '黄昏雨后的青石巷弄，暖黄灯笼倒映在积水路面，电影级侧逆光，无文字无水印。',
    directive: '高清视觉画面：{{input}}。主体清晰，光影层次自然细腻，材质真实，无文字无水印。',
  },
  edit: {
    label: '图生图编辑',
    description: '上传临时参考图或从个人资产选取原图，直接调用模型精修。',
    placeholder: '说明想修改的光影、服装或局部细节，例如：保持人物脸型不变，改为冷色月光细雨…',
    samplePrompt: '保持原图人物面部骨相与姿态不变，将背景光线改为冷色月光并增加细雨氛围。',
    directive:
      '基于参考图精准编辑：{{input}}。严格保持原图主体面部结构、身份特征与比例不变，过渡自然无拼接痕迹。',
  },
  turnaround: {
    label: '角色三视图',
    description: '16:9 纯白底左中右协调取景（胸像 / 肩线穿着 / 完整背面）。',
    placeholder: '描述角色外观与服饰设定，例如：黑发清冷剑客，月白暗纹交领长袍，束发玉簪…',
    samplePrompt:
      '16:9 纯白背景（#FFFFFF）三栏人物参考页：左正面平视胸像，中肩线水平裁切正面穿着（无头颈），右完整正后方全身，同尺度水平对齐，无标签无边框。',
    directive:
      '16:9 纯白背景（#FFFFFF）三块独立协调取景的人物参考页，角色设定：{{input}}。左栏为唯一正面平视居中头顶至胸口肖像（头顶留白），中栏为沿衣料肩线水平裁切的正面穿着栏（无头颈发丝），右栏为带完整头部的正后方全身。正背同身高同尺度同站姿，肩线/腰线/足底水平对齐，双手自然下垂，无分隔线无外框无文字。',
  },
  emptyScene: {
    label: '平视空场单视角',
    description: '生成几何合理、无人物的 16:9 单视角空场母版，供后续分镜与视频复用。',
    placeholder: '描述室内外空间与光向，例如：极简现代客厅，左侧落地窗午后暖阳，浅灰布艺沙发…',
    samplePrompt:
      '16:9 平视单视角无人物空场图：极简现代客厅，左侧落地窗引入柔和午后阳光，右侧浅灰沙发与原木茶几，透视自然无拼图分割线。',
    directive:
      '16:9 平视单视角纯净无人物空场图：{{input}}。门窗、台阶与家具建筑几何透视合理无粘连伪影，光向统一自然，画面中无人物、无拼图分割线、无水印无文字。',
  },
};

const MJ_TIP_DISMISSED_KEY = 'multimodal-canvas:home-mj-tip-dismissed';

function readMjTipDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(MJ_TIP_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeMjTipDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MJ_TIP_DISMISSED_KEY, '1');
  } catch {
    // 隐私模式或存储禁用不影响提示气泡展示。
  }
}

export type HomeImageStudioViewProps = {
  galleryState: HomeGalleryState;
  imageStudio?: HomeImageStudioController;
  userId?: string;
  galleryRefreshKey?: number;
  onRequestLogin?: () => void;
  onViewAllAssets?: () => void;
  onBackToStudio: () => void;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

/** 首页内嵌「制图工作台」：复用首页纯黑居中创作框、模型/资产/比例/清晰度悬浮卡与右侧堆叠结果，直接出图不跳画布。 */
export function HomeImageStudioView({
  galleryState,
  imageStudio,
  userId,
  galleryRefreshKey = 0,
  onRequestLogin,
  onViewAllAssets,
  onBackToStudio,
  onNavigate,
}: HomeImageStudioViewProps) {
  const [mode, setMode] = useState<HomeImageStudioMode>('mjSingle');
  const [prompt, setPrompt] = useState('');
  const [selectedStyle, setSelectedStyle] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const [resolution, setResolution] = useState<string | undefined>(undefined);
  const [mjParams, setMjParams] = useState<MidjourneyParameters>({});
  const [assetPopoverOpen, setAssetPopoverOpen] = useState(false);
  const [aspectPopoverOpen, setAspectPopoverOpen] = useState(false);
  const [resolutionPopoverOpen, setResolutionPopoverOpen] = useState(false);
  const [mjTipDismissed, setMjTipDismissed] = useState<boolean>(readMjTipDismissed);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { bind: promptBinding } = useImeDraft<HTMLTextAreaElement>({
    value: prompt,
    onCommit: setPrompt,
  });

  const activeMeta = IMAGE_MODE_META[mode];
  const isMjModelSelected = isMidjourneyModel(imageStudio?.selectedModel?.id);
  const showMjParams = Boolean(imageStudio && (isMjModelSelected || mode === 'mjSingle'));
  const attachedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const file of imageStudio?.tempFiles ?? []) {
      if (file.asset?.id) ids.add(file.asset.id);
    }
    return ids;
  }, [imageStudio?.tempFiles]);

  const handleDirectGenerate = () => {
    if (!imageStudio) {
      onRequestLogin?.();
      return;
    }
    if (imageStudio.submitting) return;
    const trimmed = prompt.trim();
    const composedPrompt = trimmed
      ? activeMeta.directive.includes('{{input}}') && !trimmed.includes(activeMeta.samplePrompt)
        ? activeMeta.directive.replaceAll('{{input}}', trimmed)
        : trimmed
      : activeMeta.samplePrompt;
    void imageStudio.generateImage({
      prompt: composedPrompt,
      styleLabel: selectedStyle,
      aspectRatio,
      resolution: isMjModelSelected ? undefined : resolution,
      ...(isMjModelSelected ? { midjourney: mjParams } : {}),
    });
  };

  const quickStyleItems = [
    {
      key: '__none__',
      label: '不预设风格',
      onClick: () => setSelectedStyle(null),
    },
    ...HOME_STYLE_OPTIONS.map((option) => ({
      key: option,
      label: (
        <span className="mc-home-dropdown-row">
          <span>{option}</span>
          {selectedStyle === option && <Check size={14} aria-hidden="true" />}
        </span>
      ),
      onClick: () => setSelectedStyle(option),
    })),
  ];

  return (
    <section className="mc-home-image-studio" aria-labelledby="mc-home-image-studio-title">
      <div className="mc-home-studio-centered">
        <div className="mc-home-view-header">
          <div>
            <p className="mc-home-eyebrow">IMAGE STUDIO</p>
            <h1 id="mc-home-image-studio-title">制图工作台</h1>
            <p className="mc-home-view-lead">
              选择出图模式与模型直接生成图片，支持上传临时参考图或选择个人资产，无需进入画布。
            </p>
          </div>
          <Button type="button" className="mc-home-ghost-btn" onClick={onBackToStudio}>
            <ArrowLeft size={15} aria-hidden="true" />
            返回工作台
          </Button>
        </div>

        <div className="mc-home-studio-mode-bar" role="group" aria-label="制图模式">
          {(Object.keys(IMAGE_MODE_META) as HomeImageStudioMode[]).map((key) => {
            const item = IMAGE_MODE_META[key];
            const active = mode === key;
            return (
              <button
                key={key}
                type="button"
                className={`mc-home-studio-mode-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => setMode(key)}
              >
                {key === 'mjSingle' ? (
                  <Sparkles size={14} aria-hidden="true" />
                ) : key === 'edit' ? (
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

        <p className="mc-home-studio-mode-hint">{activeMeta.description}</p>

        {!mjTipDismissed && (
          <div className="mc-home-mj-tip-bubble" role="status">
            <Sparkles size={14} className="mc-home-mj-tip-icon" aria-hidden="true" />
            <span>推荐使用 MJ - Midjourney 模型~</span>
            <button
              type="button"
              className="mc-home-mj-tip-close"
              aria-label="关闭推荐提示"
              onClick={() => {
                setMjTipDismissed(true);
                writeMjTipDismissed();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="mc-home-composer" role="region" aria-label="制图创作台">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,audio/*,video/*,text/*,.md,.json"
            aria-label="选择制图临时参考文件"
            className="mc-home-hidden-file-input"
            onChange={(event) => {
              const files = event.target.files;
              if (files && files.length > 0 && imageStudio) {
                void imageStudio.uploadTempFiles(files);
              }
              event.target.value = '';
            }}
          />

          <div className="mc-home-composer-top mc-home-studio-composer-top">
            <div className="mc-home-studio-top-left">
              <Tooltip title="上传临时参考文件给模型使用">
                <button
                  type="button"
                  className="mc-home-composer-plus"
                  aria-label="上传制图临时参考文件"
                  onClick={() => {
                    if (imageStudio) {
                      fileInputRef.current?.click();
                    } else {
                      onRequestLogin?.();
                    }
                  }}
                >
                  <Plus size={16} aria-hidden="true" />
                </button>
              </Tooltip>

              {imageStudio?.tempFiles.map((file) => (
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

            <button
              type="button"
              className="mc-home-studio-sample-btn"
              onClick={() => setPrompt(activeMeta.samplePrompt)}
            >
              <Sparkles size={13} aria-hidden="true" />
              <span>填入示例</span>
            </button>
          </div>

          <textarea
            rows={5}
            className="mc-home-composer-input"
            aria-label="制图画面提示词"
            placeholder={activeMeta.placeholder}
            {...promptBinding}
          />

          <div className="mc-home-composer-bar">
            <div className="mc-home-composer-actions">
              {imageStudio && (
                <HomeComposerModelPopover
                  mediaKind="image"
                  models={imageStudio.models}
                  selectedModel={imageStudio.selectedModel}
                  selectedModelKey={imageStudio.selectedModelKey}
                  loading={imageStudio.modelsLoading}
                  error={imageStudio.modelsError}
                  signedIn={Boolean(userId)}
                  onSelectModel={imageStudio.setSelectedModelKey}
                  onRefresh={imageStudio.refreshModels}
                  onRequestLogin={onRequestLogin}
                  onNavigate={onNavigate}
                />
              )}

              <div className="mc-home-tool-pill-group">
                <Dropdown menu={{ items: quickStyleItems }} trigger={['click']}>
                  <button
                    type="button"
                    className={`mc-home-tool-btn${selectedStyle ? ' is-selected-style' : ''}`}
                  >
                    <Palette size={14} aria-hidden="true" />
                    <span>{selectedStyle ?? '风格'}</span>
                  </button>
                </Dropdown>
                {selectedStyle && (
                  <button
                    type="button"
                    className="mc-home-inline-clear"
                    aria-label="移除风格预设"
                    onClick={() => setSelectedStyle(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>

              <Popover
                open={assetPopoverOpen}
                onOpenChange={setAssetPopoverOpen}
                trigger={['hover', 'click']}
                placement="top"
                mouseEnterDelay={0.08}
                mouseLeaveDelay={0.18}
                destroyOnHidden
                styles={{ container: { padding: 0 } }}
                content={
                  <HomeComposerAssetPopover
                    open={assetPopoverOpen}
                    userId={userId}
                    refreshKey={galleryRefreshKey}
                    attachedAssetIds={attachedAssetIds}
                    onSelectAsset={(asset) => {
                      imageStudio?.attachExistingAsset(asset);
                      setAssetPopoverOpen(false);
                    }}
                    onRequestLogin={() => {
                      setAssetPopoverOpen(false);
                      onRequestLogin?.();
                    }}
                    onViewAllAssets={
                      onViewAllAssets
                        ? () => {
                            setAssetPopoverOpen(false);
                            onViewAllAssets();
                          }
                        : undefined
                    }
                  />
                }
              >
                <button
                  type="button"
                  className={`mc-home-tool-btn${assetPopoverOpen ? ' is-open' : ''}`}
                  aria-label="选择个人资产"
                  aria-expanded={assetPopoverOpen}
                >
                  <Images size={14} aria-hidden="true" />
                  <span>资产</span>
                </button>
              </Popover>

              {showMjParams ? (
                <HomeComposerMidjourneyPopover
                  value={mjParams}
                  prompt={prompt}
                  aspectRatio={aspectRatio}
                  disabled={imageStudio?.submitting}
                  onAspectRatioChange={setAspectRatio}
                  onChange={setMjParams}
                />
              ) : (
                <>
                  <Popover
                    open={aspectPopoverOpen}
                    onOpenChange={setAspectPopoverOpen}
                    trigger={['hover', 'click']}
                    placement="top"
                    mouseEnterDelay={0.08}
                    mouseLeaveDelay={0.15}
                    destroyOnHidden
                    styles={{ container: { padding: 0 } }}
                    content={
                      <div className="mc-home-popover-card" role="group" aria-label="画面比例">
                        <p className="mc-home-popover-title">画面比例</p>
                        <div className="mc-home-ratio-grid">
                          {HOME_ASPECT_RATIOS.map((ratio) => {
                            const meta = HOME_RATIO_META[ratio];
                            const active = aspectRatio === ratio;
                            return (
                              <button
                                key={ratio}
                                type="button"
                                className={`mc-home-ratio-option${active ? ' is-active' : ''}`}
                                aria-pressed={active}
                                onClick={() => {
                                  setAspectRatio(ratio);
                                  setAspectPopoverOpen(false);
                                }}
                              >
                                <span className="mc-home-ratio-box-wrap" aria-hidden="true">
                                  <span
                                    className="mc-home-ratio-box"
                                    style={{ width: meta.w, height: meta.h }}
                                  />
                                </span>
                                <strong>{ratio}</strong>
                                <span>{meta.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    }
                  >
                    <button
                      type="button"
                      className={`mc-home-tool-btn${aspectPopoverOpen ? ' is-open' : ''}`}
                      aria-label={`选择画面比例，当前 ${aspectRatio}`}
                      aria-expanded={aspectPopoverOpen}
                    >
                      <span>{aspectRatio}</span>
                    </button>
                  </Popover>

                  {imageStudio && (
                    <Popover
                      open={resolutionPopoverOpen}
                      onOpenChange={setResolutionPopoverOpen}
                      trigger={['hover', 'click']}
                      placement="top"
                      mouseEnterDelay={0.08}
                      mouseLeaveDelay={0.15}
                      destroyOnHidden
                      styles={{ container: { padding: 0 } }}
                      content={
                        <div className="mc-home-popover-card" role="group" aria-label="清晰度">
                          <p className="mc-home-popover-title">清晰度</p>
                          <div className="mc-home-resolution-grid">
                            {HOME_RESOLUTION_META.map((item) => {
                              const selected = (resolution ?? '') === item.value;
                              return (
                                <button
                                  key={item.value || 'default'}
                                  type="button"
                                  className={`mc-home-resolution-option${selected ? ' is-active' : ''}`}
                                  aria-pressed={selected}
                                  onClick={() => {
                                    setResolution(item.value || undefined);
                                    setResolutionPopoverOpen(false);
                                  }}
                                >
                                  <strong>{item.label}</strong>
                                  <span>{item.hint}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      }
                    >
                      <button
                        type="button"
                        className={`mc-home-tool-btn${resolutionPopoverOpen ? ' is-open' : ''}`}
                        aria-label={`选择清晰度，当前 ${resolution ?? '默认'}`}
                        aria-expanded={resolutionPopoverOpen}
                      >
                        <span>{resolution ?? '默认'}</span>
                      </button>
                    </Popover>
                  )}
                </>
              )}
            </div>

            <Tooltip title="使用所选模型直接生成图片（不跳转画布）">
              <button
                type="button"
                className="mc-home-send-btn"
                aria-label="直接生成图片"
                disabled={imageStudio?.submitting}
                onClick={handleDirectGenerate}
              >
                {imageStudio?.submitting ? (
                  <Loader2 size={16} className="mc-home-spin" aria-hidden="true" />
                ) : (
                  <ArrowUp size={16} aria-hidden="true" />
                )}
              </button>
            </Tooltip>
          </div>
        </div>

        {imageStudio?.submitError && (
          <Alert
            className="mc-home-alert"
            type="error"
            showIcon
            title={imageStudio.submitError}
            closable={{
              'aria-label': '关闭生成错误提示',
              onClose: imageStudio.clearSubmitError,
            }}
          />
        )}

        <div className="mc-home-studio-gallery-section">
          <div className="mc-home-studio-gallery-head">
            <h2>近期出图与参考</h2>
            <span>满意的结果可悬浮「资产」随时复用</span>
          </div>
          <HomeGallery state={galleryState} />
        </div>
      </div>

      {imageStudio && imageStudio.jobs.length > 0 && (
        <HomeGenerationResults
          layout="sideStack"
          jobs={imageStudio.jobs}
          onUseAsReference={(asset) => imageStudio.attachExistingAsset(asset)}
          onCancelJob={(runId) => void imageStudio.cancelJob(runId)}
          onRemoveJob={imageStudio.removeJob}
          onNavigate={onNavigate}
        />
      )}
    </section>
  );
}
