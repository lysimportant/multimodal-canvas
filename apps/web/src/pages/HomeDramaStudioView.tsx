import type { Asset } from '@multimodal-canvas/domain';
import { Button } from '@multimodal-canvas/ui';
import { Alert, Popover } from 'antd';
import {
  ArrowLeft,
  AtSign,
  Clapperboard,
  Coins,
  Download,
  ExternalLink,
  Film,
  FileAudio,
  FileText,
  Images,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';

import { apiFetch } from '../auth-client';
import { isImeKeyboardEvent, useImeDraft } from '../ime';
import { AppLink, appPaths } from '../routing';
import { videoGenerationPresentation } from '../run-update-utils';
import { API_BASE_URL } from '../workspace/contracts';
import { HomeComposerAssetPopover } from './HomeComposerAssetPopover';
import { HomeComposerModelPopover } from './HomeComposerModelPopover';
import { resolveDramaVideoButtonPrice } from './drama-video-pricing';
import { HOME_ASPECT_RATIOS, HOME_RATIO_META } from './home-templates';
import type {
  HomeGenerationJob,
  HomeImageStudioController,
  HomeTempFile,
} from './use-home-image-studio';

const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p', '2K', '4K'] as const;
const VIDEO_DURATION_PRESETS = [5, 10, 15, 30, 45] as const;

const STATUS_LABELS: Record<HomeGenerationJob['status'], string> = {
  draft: '草稿',
  queued: '排队中',
  preparing: '准备中',
  running: '生成中',
  processing: '处理中',
  archiving: '归档中',
  cancel_requested: '取消中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function buildReferenceToken(files: readonly HomeTempFile[], targetIndex: number): string {
  const target = files[targetIndex]!;
  let count = 0;
  for (let i = 0; i <= targetIndex; i += 1) {
    if (files[i]!.mediaType === target.mediaType) count += 1;
  }
  if (target.mediaType === 'video') return `@视频${count}`;
  if (target.mediaType === 'audio') return `@音频${count}`;
  if (target.mediaType === 'text') return `@文本${count}`;
  return `@图${count}`;
}

function AuthenticatedVideoPlayer({ asset }: { asset: Asset }) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const version = asset.latestVersion ?? 1;
    const url = `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/versions/${version}/content`;
    const controller = new AbortController();
    let activeUrl: string | null = null;
    setBlobUrl(null);
    setError(null);

    void apiFetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`视频加载失败（${response.status}）`);
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        activeUrl = URL.createObjectURL(blob);
        setBlobUrl(activeUrl);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '视频加载失败');
      });

    return () => {
      controller.abort();
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [asset.id, asset.latestVersion]);

  if (error) {
    return <div className="mc-drama-empty-state">{error}</div>;
  }
  if (!blobUrl) {
    return (
      <div className="mc-drama-empty-state">
        <Loader2 size={24} className="mc-home-spin" aria-hidden="true" />
        <span>正在加载视频预览…</span>
      </div>
    );
  }
  return (
    <video
      src={blobUrl}
      controls
      playsInline
      loop
      className="mc-drama-video-player"
      aria-label={`视频预览 ${asset.name}`}
    />
  );
}

export type HomeDramaStudioViewProps = {
  embeddedShortcuts?: boolean;
  imageStudio?: HomeImageStudioController;
  userId?: string;
  galleryRefreshKey?: number;
  onRequestLogin?: () => void;
  onViewAllAssets?: () => void;
  onBackToStudio: () => void;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

/** 首页内嵌「短漫剧工作台」：双栏视频直出工作台，直接调用画布视频模型，支持最高 45s 镜头时长与无密钥配置直连。 */
export function HomeDramaStudioView({
  embeddedShortcuts,
  imageStudio,
  userId,
  galleryRefreshKey = 0,
  onRequestLogin,
  onViewAllAssets,
  onBackToStudio,
  onNavigate,
}: HomeDramaStudioViewProps) {
  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState<string>('16:9');
  const [resolution, setResolution] = useState<(typeof VIDEO_RESOLUTIONS)[number]>('720p');
  const [duration, setDuration] = useState<number>(15);
  const [referenceMode, setReferenceMode] = useState<'omni' | 'firstFrame'>('omni');
  const [assetPopoverOpen, setAssetPopoverOpen] = useState(false);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [submittingVideo, setSubmittingVideo] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const { bind: promptBinding, isComposing: promptIsComposing } = useImeDraft<HTMLTextAreaElement>({
    value: prompt,
    onCommit: setPrompt,
  });

  const videoJobs = imageStudio?.videoJobs ?? [];
  const activeJob = useMemo(
    () => videoJobs.find((job) => job.runId === selectedJobId) ?? videoJobs[0] ?? null,
    [selectedJobId, videoJobs],
  );
  const activeProgress = submittingVideo
    ? videoGenerationPresentation('preparing', undefined, undefined)
    : videoGenerationPresentation(
        activeJob?.status,
        activeJob?.platformJobId,
        activeJob?.videoProgress,
      );
  const attachedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const file of imageStudio?.tempFiles ?? []) {
      if (file.asset?.id) ids.add(file.asset.id);
    }
    return ids;
  }, [imageStudio?.tempFiles]);
  const hasReferenceVideo = useMemo(
    () => (imageStudio?.tempFiles ?? []).some((file) => file.mediaType === 'video'),
    [imageStudio?.tempFiles],
  );
  const submitPrice = useMemo(
    () =>
      resolveDramaVideoButtonPrice(imageStudio?.selectedVideoModel?.pricingSummary, {
        resolution,
        duration,
        hasReferenceVideo,
      }),
    [duration, hasReferenceVideo, imageStudio?.selectedVideoModel?.pricingSummary, resolution],
  );

  const handleSubmit = () => {
    if (!imageStudio?.generateVideo) {
      onRequestLogin?.();
      return;
    }
    if (imageStudio.submitting) return;
    setSubmittingVideo(true);
    void imageStudio
      .generateVideo({
        prompt,
        aspectRatio,
        resolution,
        duration,
        referenceMode,
      })
      .then((ok) => {
        if (ok) setSelectedJobId(null);
      })
      .finally(() => setSubmittingVideo(false));
  };

  const handleInsertRef = () => {
    const files = imageStudio?.tempFiles ?? [];
    if (files.length === 0) {
      setAssetPopoverOpen(true);
      return;
    }
    const token = buildReferenceToken(files, files.length - 1);
    setPrompt((current) => (current.trim() ? `${current.trimEnd()} ${token} ` : `${token} `));
    textareaRef.current?.focus();
  };

  const handleDurationInput = (raw: string) => {
    if (!raw) return;
    const parsed = Math.round(Number(raw));
    if (!Number.isFinite(parsed)) return;
    setDuration(Math.max(1, Math.min(45, parsed)));
  };

  const handleDownloadVideo = async (asset: Asset) => {
    if (downloadingId) return;
    setDownloadingId(asset.id);
    try {
      const version = asset.latestVersion ?? 1;
      const response = await apiFetch(
        `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/versions/${version}/content`,
      );
      if (!response.ok) return;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = asset.name || `lovetv-${asset.id}.mp4`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <section className="mc-drama-studio" aria-labelledby="mc-drama-studio-title">
      <h1 id="mc-drama-studio-title" className="mc-visually-hidden">
        短漫剧工作台
      </h1>
      <div className="mc-drama-studio-grid">
        {/* 左侧创作控制面板 */}
        <aside className="mc-drama-panel" role="region" aria-label="短漫剧创作参数">
          <div className="mc-drama-field">
            <div className="mc-drama-field-head">
              <label htmlFor="mc-drama-prompt-input">运镜与动作描述</label>
              <button type="button" className="mc-drama-inline-btn" onClick={handleInsertRef}>
                <AtSign size={12} aria-hidden="true" />
                <span>引用素材</span>
              </button>
            </div>
            <textarea
              id="mc-drama-prompt-input"
              ref={textareaRef}
              rows={5}
              className="mc-drama-textarea"
              aria-label="运镜与动作描述"
              placeholder={`描述主体动作与镜头运动；点右上 @ 引用素材关联 @图1 / @视频1 / @音频1… (${
                embeddedShortcuts ? 'Ctrl + Enter 放大，Cmd + Enter 生成' : 'Cmd/Ctrl + Enter 生成'
              })`}
              {...promptBinding}
              onKeyDown={(event) => {
                if (isImeKeyboardEvent(event) || promptIsComposing()) return;
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  handleSubmit();
                }
              }}
            />
          </div>

          <div className="mc-drama-field">
            <span className="mc-drama-field-label">模型</span>
            {imageStudio ? (
              <div className="mc-drama-model-slot">
                <HomeComposerModelPopover
                  mediaKind="video"
                  models={imageStudio.videoModels ?? []}
                  selectedModel={imageStudio.selectedVideoModel ?? null}
                  selectedModelKey={imageStudio.selectedVideoModelKey}
                  loading={imageStudio.modelsLoading}
                  error={imageStudio.modelsError}
                  signedIn={Boolean(userId)}
                  onSelectModel={(key) => imageStudio.setSelectedVideoModelKey?.(key)}
                  onRefresh={imageStudio.refreshModels}
                  onRequestLogin={onRequestLogin}
                  onNavigate={onNavigate}
                />
              </div>
            ) : (
              <button
                type="button"
                className="mc-home-model-trigger is-video"
                onClick={() => onRequestLogin?.()}
              >
                <Film
                  size={13}
                  className="mc-home-model-trigger-icon is-video"
                  aria-hidden="true"
                />
                <span className="mc-home-model-trigger-name">登录后选择视频模型</span>
              </button>
            )}
          </div>

          <div className="mc-drama-field">
            <div className="mc-drama-field-head">
              <span className="mc-drama-field-label">首帧 / 多参考图</span>
              <div className="mc-drama-ref-head-actions">
                <button
                  type="button"
                  className={`mc-drama-mini-toggle${referenceMode === 'omni' ? ' is-active' : ''}`}
                  aria-pressed={referenceMode === 'omni'}
                  onClick={() => setReferenceMode('omni')}
                >
                  多参考
                </button>
                <button
                  type="button"
                  className={`mc-drama-mini-toggle${referenceMode === 'firstFrame' ? ' is-active' : ''}`}
                  aria-pressed={referenceMode === 'firstFrame'}
                  onClick={() => setReferenceMode('firstFrame')}
                >
                  首帧
                </button>
                <Popover
                  open={assetPopoverOpen}
                  onOpenChange={setAssetPopoverOpen}
                  trigger={['hover', 'click']}
                  placement="rightTop"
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
                    className="mc-drama-inline-btn"
                    aria-label="选择个人资产"
                    aria-expanded={assetPopoverOpen}
                  >
                    <Images size={12} aria-hidden="true" />
                    <span>资产</span>
                  </button>
                </Popover>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,video/*,audio/*"
              aria-label="选择视频参考素材"
              className="mc-home-hidden-file-input"
              onChange={(event) => {
                const files = event.target.files;
                if (files && files.length > 0 && imageStudio) {
                  void imageStudio.uploadTempFiles(files);
                }
                event.target.value = '';
              }}
            />

            <div className="mc-drama-ref-grid">
              <button
                type="button"
                className="mc-drama-upload-tile"
                aria-label="上传视频参考素材"
                onClick={() => {
                  if (imageStudio) {
                    fileInputRef.current?.click();
                  } else {
                    onRequestLogin?.();
                  }
                }}
              >
                <Plus size={18} aria-hidden="true" />
              </button>

              {(imageStudio?.tempFiles ?? []).map((file, idx) => {
                const token = buildReferenceToken(imageStudio!.tempFiles, idx);
                return (
                  <div
                    key={file.localId}
                    className={`mc-drama-ref-tile is-${file.status}`}
                    title={file.error ?? `${token} · ${file.name}`}
                  >
                    {file.previewUrl ? (
                      <img src={file.previewUrl} alt={file.name} />
                    ) : file.mediaType === 'video' ? (
                      <Film size={16} aria-hidden="true" />
                    ) : file.mediaType === 'audio' ? (
                      <FileAudio size={16} aria-hidden="true" />
                    ) : (
                      <FileText size={16} aria-hidden="true" />
                    )}
                    <span className="mc-drama-ref-token">{token}</span>
                    {file.status === 'uploading' && (
                      <span className="mc-drama-ref-progress">{file.progress}%</span>
                    )}
                    <button
                      type="button"
                      className="mc-drama-ref-remove"
                      aria-label={`移除参考文件 ${file.name}`}
                      onClick={() => imageStudio?.removeTempFile(file.localId)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="mc-drama-field">
            <span className="mc-drama-field-label">画幅比例</span>
            <div className="mc-drama-ratio-grid" role="group" aria-label="视频画幅比例">
              {HOME_ASPECT_RATIOS.map((ratio) => {
                const meta = HOME_RATIO_META[ratio];
                const active = aspectRatio === ratio;
                return (
                  <button
                    key={ratio}
                    type="button"
                    className={`mc-drama-ratio-btn${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => setAspectRatio(ratio)}
                  >
                    <span className="mc-drama-ratio-box-wrap" aria-hidden="true">
                      <span
                        className="mc-drama-ratio-box"
                        style={{
                          width: Math.round(meta.w * 0.65),
                          height: Math.round(meta.h * 0.65),
                        }}
                      />
                    </span>
                    <span>{ratio}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mc-drama-field">
            <span className="mc-drama-field-label">视频清晰度</span>
            <div className="mc-drama-segment" role="group" aria-label="视频清晰度">
              {VIDEO_RESOLUTIONS.map((item) => {
                const active = resolution === item;
                return (
                  <button
                    key={item}
                    type="button"
                    className={active ? 'is-active' : undefined}
                    aria-pressed={active}
                    onClick={() => setResolution(item)}
                  >
                    {item}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mc-drama-field">
            <div className="mc-drama-field-head">
              <label htmlFor="mc-drama-duration-input" className="mc-drama-field-label">
                镜头时长
              </label>
              <div className="mc-drama-duration-input-wrap">
                <input
                  id="mc-drama-duration-input"
                  type="number"
                  min={1}
                  max={45}
                  value={duration}
                  aria-label="镜头时长（秒）"
                  className="mc-drama-duration-input"
                  onChange={(event) => handleDurationInput(event.target.value)}
                />
                <span>秒 (4-45s)</span>
              </div>
            </div>
            <div className="mc-drama-segment is-5" role="group" aria-label="镜头时长档位">
              {VIDEO_DURATION_PRESETS.map((preset) => {
                const active = duration === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    className={active ? 'is-active' : undefined}
                    aria-pressed={active}
                    onClick={() => setDuration(preset)}
                  >
                    {preset}s
                  </button>
                );
              })}
            </div>
          </div>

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

          <button
            type="button"
            className="mc-drama-submit-btn"
            disabled={imageStudio?.submitting}
            title={submitPrice?.detail}
            onClick={handleSubmit}
          >
            {imageStudio?.submitting ? (
              <>
                <Loader2 size={15} className="mc-home-spin" aria-hidden="true" />
                <span>正在提交生成…</span>
              </>
            ) : (
              <>
                <span>生成视频</span>
                {submitPrice && (
                  <span className="mc-drama-submit-price" data-testid="drama-submit-price">
                    <Coins size={13} aria-hidden="true" />
                    <span>{submitPrice.label}</span>
                  </span>
                )}
              </>
            )}
          </button>
        </aside>

        {/* 右侧视频放映舞台 */}
        <section className="mc-drama-stage" role="region" aria-label="视频放映舞台">
          <div className="mc-drama-stage-head">
            <div className="mc-drama-stage-title">
              <h2>视频放映舞台</h2>
              <span className="mc-drama-spec-pill">
                {resolution} / {aspectRatio} / {duration}s
              </span>
            </div>
            <Button type="button" className="mc-home-ghost-btn" onClick={onBackToStudio}>
              <ArrowLeft size={14} aria-hidden="true" />
              返回工作台
            </Button>
          </div>

          <div className="mc-drama-viewport">
            {activeProgress ? (
              <div className="mc-drama-progress-stage">
                <Loader2 size={28} className="mc-home-spin" aria-hidden="true" />
                <strong aria-live="polite">
                  {activeProgress.label}
                  {activeProgress.progress !== undefined ? ` ${activeProgress.progress}%` : ''}
                </strong>
                <progress
                  className="mc-home-result-progress-track"
                  style={{ accentColor: 'var(--mc-accent)' }}
                  max={100}
                  value={activeProgress.progress}
                  aria-label="运行进度"
                  aria-valuetext={
                    activeProgress.progress === undefined
                      ? `${activeProgress.label}，具体进度暂不可用`
                      : undefined
                  }
                />
                <p>{submittingVideo ? prompt : activeJob?.prompt}</p>
                {!submittingVideo &&
                  activeJob &&
                  activeJob.status !== 'archiving' &&
                  activeJob.videoProgress?.stage !== 'completed' && (
                    <button
                      type="button"
                      className="mc-home-result-cancel"
                      onClick={() => void imageStudio?.cancelJob(activeJob.runId)}
                    >
                      取消生成
                    </button>
                  )}
              </div>
            ) : !activeJob ? (
              <div className="mc-drama-empty-state">
                <Clapperboard size={32} aria-hidden="true" />
                <p>提交运镜提示词或首帧图像后在此预览播放</p>
              </div>
            ) : activeJob.status === 'succeeded' && activeJob.resultAsset ? (
              <div className="mc-drama-player-wrap">
                <AuthenticatedVideoPlayer asset={activeJob.resultAsset} />
                <div className="mc-drama-player-actions">
                  <button
                    type="button"
                    className="mc-home-result-action"
                    disabled={downloadingId === activeJob.resultAsset.id}
                    onClick={() => void handleDownloadVideo(activeJob.resultAsset!)}
                  >
                    <Download size={13} aria-hidden="true" />
                    <span>
                      {downloadingId === activeJob.resultAsset.id ? '下载中…' : '下载视频'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="mc-home-result-action"
                    onClick={() => imageStudio?.attachExistingAsset(activeJob.resultAsset!)}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>作为参考</span>
                  </button>
                  <AppLink
                    className="mc-home-result-action is-link"
                    to={appPaths.project(activeJob.projectId)}
                    onClick={(event) => onNavigate?.(appPaths.project(activeJob.projectId), event)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>画布打开</span>
                  </AppLink>
                </div>
              </div>
            ) : (
              <div className="mc-drama-empty-state is-error">
                <p>
                  {activeJob.error ||
                    (activeJob.status === 'cancelled' ? '任务已取消' : '视频生成失败')}
                </p>
                <AppLink
                  className="mc-home-result-action is-link"
                  to={appPaths.project(activeJob.projectId)}
                  onClick={(event) => onNavigate?.(appPaths.project(activeJob.projectId), event)}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>画布打开</span>
                </AppLink>
              </div>
            )}
          </div>

          {videoJobs.length > 0 && (
            <div className="mc-drama-history-bar" role="list" aria-label="视频生成历史">
              {videoJobs.map((job) => {
                const selected = activeJob?.runId === job.runId;
                const progress = videoGenerationPresentation(
                  job.status,
                  job.platformJobId,
                  job.videoProgress,
                );
                return (
                  <div key={job.runId} className="mc-drama-history-item-wrap" role="listitem">
                    <button
                      type="button"
                      className={`mc-drama-history-item${selected ? ' is-active' : ''}`}
                      aria-pressed={selected}
                      onClick={() => setSelectedJobId(job.runId)}
                    >
                      <span className={`mc-home-result-status is-${job.status}`}>
                        {progress?.label ?? STATUS_LABELS[job.status]}
                      </span>
                      <strong>{job.modelName}</strong>
                      <small>
                        {job.duration ? `${job.duration}s` : ''} {job.aspectRatio ?? ''}
                      </small>
                    </button>
                    {!progress && (
                      <button
                        type="button"
                        className="mc-drama-history-remove"
                        aria-label="移除该视频记录"
                        onClick={() => imageStudio?.removeJob(job.runId)}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
