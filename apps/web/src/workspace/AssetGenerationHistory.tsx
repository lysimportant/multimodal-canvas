import { Button } from '@multimodal-canvas/ui';
import { Select } from 'antd';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Eye } from 'lucide-react';
import type { Asset } from '@multimodal-canvas/domain';
import { apiFetch } from '../auth-client';
import { fetchAssetVersions, type AssetVersionSummary } from '../result-versions';
import { fetchAssetRequestPrompt, saveRequestPromptSummary } from '../request-prompts';
import { API_BASE_URL } from './contracts';
import { AssetViewerDialog } from './AssetPreview';
import type { RequestPromptDialogState } from './RequestPromptDialog';

const RequestPromptDialog = lazy(() =>
  import('./RequestPromptDialog').then((module) => ({ default: module.RequestPromptDialog })),
);

/**
 * 资源版本历史入口；删除原节点后仍按资产权限查询说明、摘要和耗时。
 * @param asset 当前用户可见的资源，默认读取最新不可变版本。
 * @param onClose 关闭历史窗口并回到资源入口。
 * @returns 可切换版本、编辑摘要和预览内容的弹窗；加载失败显示重试，切换版本取消旧查询。
 */
export function AssetGenerationHistory({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const [versions, setVersions] = useState<AssetVersionSummary[]>([]);
  const [version, setVersion] = useState<number>();
  const [state, setState] = useState<RequestPromptDialogState>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchAssetVersions(asset.id, API_BASE_URL, apiFetch, signal)
      .then((records) => {
        if (signal.aborted) return;
        setVersions(records);
        setVersion((current) => current ?? records.at(-1)?.version);
        if (!records.length) setState({ status: 'missing' });
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setState({
            status: 'failed',
            message: error instanceof Error ? error.message : '版本加载失败',
          });
      });
    return () => controller.abort();
  }, [asset.id, retry]);

  useEffect(() => {
    if (!version) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    void fetchAssetRequestPrompt(asset.id, version, API_BASE_URL, apiFetch, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setState(
          result.record
            ? {
                status: 'ready',
                record: result.record,
                recordId: result.recordId,
                timing: result.timing,
              }
            : result.inputSnapshot
              ? { status: 'input', historical: true, text: result.inputSnapshot.text }
              : { status: 'missing' },
        );
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            status: 'failed',
            message: error instanceof Error ? error.message : '生成说明加载失败',
          });
      });
    return () => controller.abort();
  }, [asset.id, version, retry]);

  const selected = versions.find((entry) => entry.version === version);
  return (
    <>
      <Suspense fallback={null}>
        <RequestPromptDialog
          state={state}
          open={!previewOpen}
          triggerId={`asset-history-${asset.id}`}
          onClose={onClose}
          onRetry={() => setRetry((current) => current + 1)}
          versionActions={
            <div className="request-prompt-block-head">
              <label>
                结果版本{' '}
                <Select<number>
                  aria-label="结果版本"
                  value={version}
                  virtual={false}
                  options={versions.map((entry) => ({
                    value: entry.version,
                    label: `v${entry.version}`,
                  }))}
                  onChange={setVersion}
                />
              </label>
              <Button
                className="icon-button"
                type="button"
                aria-label="预览此版本"
                title="预览此版本"
                disabled={!selected}
                onClick={() => setPreviewOpen(true)}
              >
                <Eye size={16} />
              </Button>
            </div>
          }
          onSaveSummary={
            state.status === 'ready' && state.recordId && version
              ? async (summary) => {
                  const savedState = state;
                  const record = await saveRequestPromptSummary(
                    asset.id,
                    version,
                    savedState.recordId!,
                    summary,
                    API_BASE_URL,
                  );
                  setState((current) =>
                    current === savedState ? { ...savedState, record } : current,
                  );
                }
              : undefined
          }
        />
      </Suspense>
      {previewOpen && selected ? (
        <AssetViewerDialog
          asset={{ ...asset, contentUrl: selected.contentUrl, sizeBytes: selected.sizeBytes }}
          open
          onOpenChange={setPreviewOpen}
        />
      ) : null}
    </>
  );
}
