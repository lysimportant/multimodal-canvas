import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { AssetLibraryModal } from './AssetLibraryModal';

const onCanvasAsset: Asset = {
  id: 'asset-on-canvas',
  name: '画布中视频.mp4',
  mediaType: 'video',
  mimeType: 'video/mp4',
  sizeBytes: 1024,
  status: 'ready',
  contentUrl: 'https://assets.example/on-canvas.mp4',
  tags: [],
  metadata: { generated: true },
};

const removedGeneratedAsset: Asset = {
  id: 'asset-removed-gen',
  name: '已删除节点生成图.png',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 2048,
  status: 'ready',
  contentUrl: 'https://assets.example/removed.png',
  tags: [],
  metadata: {
    generated: true,
    expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
    retentionHours: 504,
  },
};

afterEach(cleanup);

describe('AssetLibraryModal', () => {
  it('默认展示可找回素材及 21 天倒计时，支持切换全部并找回至画布', async () => {
    const user = userEvent.setup();
    const onRestoreToCanvas = vi.fn();
    render(
      <AssetLibraryModal
        open
        projectId={null}
        userId={null}
        canvasReferencedAssetIds={new Set([onCanvasAsset.id])}
        fallbackAssets={[onCanvasAsset, removedGeneratedAsset]}
        onClose={vi.fn()}
        onRestoreToCanvas={onRestoreToCanvas}
      />,
    );

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('已删除节点生成图.png')).toBeInTheDocument();
    expect(within(dialog).queryByText('画布中视频.mp4')).not.toBeInTheDocument();
    expect(within(dialog).getByText('未在画布')).toBeInTheDocument();
    expect(within(dialog).getByText('生成资源')).toBeInTheDocument();
    expect(within(dialog).getByText(/天后过期/)).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: '找回至画布 已删除节点生成图.png' }),
    );
    expect(onRestoreToCanvas).toHaveBeenCalledExactlyOnceWith(removedGeneratedAsset);

    await user.click(within(dialog).getByRole('tab', { name: /全部素材/ }));
    expect(within(dialog).getByText('画布中视频.mp4')).toBeInTheDocument();
    expect(within(dialog).getByText('已在画布')).toBeInTheDocument();
  });

  it('可找回列表为空但有画布素材时提供查看全部素材入口', async () => {
    const user = userEvent.setup();
    render(
      <AssetLibraryModal
        open
        projectId={null}
        userId={null}
        canvasReferencedAssetIds={new Set([onCanvasAsset.id])}
        fallbackAssets={[onCanvasAsset]}
        onClose={vi.fn()}
        onRestoreToCanvas={vi.fn()}
      />,
    );

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('当前页暂无已从画布移除的素材')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '查看全部素材' }));
    expect(within(dialog).getByText('画布中视频.mp4')).toBeInTheDocument();
  });
});
