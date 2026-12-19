import type { Asset } from '@multimodal-canvas/domain';
import { Modal } from 'antd';
import { Download, ExternalLink, ImagePlus, Loader2, X } from 'lucide-react';
import { useState, type MouseEvent } from 'react';

import { apiFetch } from '../auth-client';
import { AppLink, appPaths } from '../routing';
import { API_BASE_URL } from '../workspace/contracts';
import { getImageThumbnailSource } from '../workspace/image-thumbnail-cache';
import { useImageThumbnail } from '../workspace/use-image-thumbnail';
import type { HomeGenerationJob } from './use-home-image-studio';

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

function isJobActive(status: HomeGenerationJob['status']): boolean {
  return (
    status === 'queued' ||
    status === 'preparing' ||
    status === 'running' ||
    status === 'processing' ||
    status === 'cancel_requested'
  );
}

function HomeResultThumbnail({ asset, onOpen }: { asset: Asset; onOpen: (asset: Asset) => void }) {
  const source = getImageThumbnailSource(asset);
  const preview = useImageThumbnail(source, 0);
  const [failed, setFailed] = useState(false);

  return (
    <button
      type="button"
      className="mc-home-result-preview"
      aria-label={`放大预览 ${asset.name}`}
      onClick={() => onOpen(asset)}
    >
      {preview.url && !preview.error && !failed ? (
        <img src={preview.url} alt={asset.name} onError={() => setFailed(true)} />
      ) : (
        <span className="mc-home-result-preview-fallback">
          {preview.error || failed ? '预览加载失败' : '正在加载预览…'}
        </span>
      )}
    </button>
  );
}

function HomeResultLightboxImage({ asset }: { asset: Asset }) {
  const version = asset.latestVersion ?? 1;
  const contentUrl = `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/versions/${version}/content`;
  const preview = useImageThumbnail(
    {
      url: contentUrl,
      immutable: true,
    },
    0,
  );

  if (preview.url && !preview.error) {
    return <img src={preview.url} alt={asset.name} className="mc-home-lightbox-img" />;
  }
  return (
    <div className="mc-home-lightbox-fallback">
      {preview.error ? '原图加载失败，请点击下载查看' : '正在加载原图…'}
    </div>
  );
}

export type HomeGenerationResultsProps = {
  jobs: HomeGenerationJob[];
  onUseAsReference?: (asset: Asset) => void;
  onCancelJob?: (runId: string) => void;
  onRemoveJob?: (runId: string) => void;
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
};

/** 首页直接调用模型后的任务进度与结果卡片列表。 */
export function HomeGenerationResults({
  jobs,
  onUseAsReference,
  onCancelJob,
  onRemoveJob,
  onNavigate,
}: HomeGenerationResultsProps) {
  const [lightboxAsset, setLightboxAsset] = useState<Asset | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  if (jobs.length === 0) return null;

  const handleDownload = async (asset: Asset) => {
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
      link.download = asset.name || `lovetv-${asset.id}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <section className="mc-home-results-section" aria-label="本次生成结果">
      <div className="mc-home-results-grid" role="list">
        {jobs.map((job) => {
          const active = isJobActive(job.status);
          const canvasHref = appPaths.project(job.projectId);
          return (
            <article key={job.runId} className="mc-home-result-card" role="listitem">
              <div className="mc-home-result-head">
                <div className="mc-home-result-meta">
                  <span className={`mc-home-result-status is-${job.status}`}>
                    {active && <Loader2 size={11} className="mc-home-spin" aria-hidden="true" />}
                    {STATUS_LABELS[job.status]}
                    {active && job.progress > 0 ? ` ${Math.round(job.progress)}%` : ''}
                  </span>
                  <strong title={job.modelAlias}>{job.modelName}</strong>
                  {job.aspectRatio && <span>{job.aspectRatio}</span>}
                  {job.resolution && <span>{job.resolution}</span>}
                </div>
                {onRemoveJob && !active && (
                  <button
                    type="button"
                    className="mc-home-result-dismiss"
                    aria-label="移除该记录"
                    onClick={() => onRemoveJob(job.runId)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="mc-home-result-body">
                {job.status === 'succeeded' && job.resultAsset ? (
                  <HomeResultThumbnail asset={job.resultAsset} onOpen={setLightboxAsset} />
                ) : active ? (
                  <div className="mc-home-result-progress-box">
                    <div className="mc-home-result-progress-track">
                      <div
                        className="mc-home-result-progress-fill"
                        style={{ width: `${Math.max(8, Math.min(100, job.progress))}%` }}
                      />
                    </div>
                    <p className="mc-home-result-prompt-snippet">{job.prompt}</p>
                    {onCancelJob && (
                      <button
                        type="button"
                        className="mc-home-result-cancel"
                        onClick={() => onCancelJob(job.runId)}
                      >
                        取消生成
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="mc-home-result-error">
                    <p>{job.error || (job.status === 'cancelled' ? '任务已取消' : '生成失败')}</p>
                  </div>
                )}
              </div>

              <div className="mc-home-result-foot">
                {job.status === 'succeeded' && job.resultAsset && (
                  <>
                    {onUseAsReference && (
                      <button
                        type="button"
                        className="mc-home-result-action"
                        onClick={() => onUseAsReference(job.resultAsset!)}
                      >
                        <ImagePlus size={13} aria-hidden="true" />
                        <span>作为参考图</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="mc-home-result-action"
                      disabled={downloadingId === job.resultAsset.id}
                      onClick={() => void handleDownload(job.resultAsset!)}
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>{downloadingId === job.resultAsset.id ? '下载中…' : '下载'}</span>
                    </button>
                  </>
                )}
                <AppLink
                  className="mc-home-result-action is-link"
                  to={canvasHref}
                  onClick={(event) => onNavigate?.(canvasHref, event)}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>画布打开</span>
                </AppLink>
              </div>
            </article>
          );
        })}
      </div>

      <Modal
        open={Boolean(lightboxAsset)}
        onCancel={() => setLightboxAsset(null)}
        footer={null}
        width={880}
        centered
        title={lightboxAsset?.name ?? '图片预览'}
        destroyOnHidden
      >
        {lightboxAsset && <HomeResultLightboxImage asset={lightboxAsset} />}
      </Modal>
    </section>
  );
}
