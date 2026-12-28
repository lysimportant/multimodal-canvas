import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';

import { clearAuthSession, persistAuthSession } from './auth-client';
import { ResourceMentionEditor } from './ResourceMentionEditor';
import { mentionUsageKey, readMentionUsage, recordMentionUsage } from './resource-mention-usage';
import type { ProjectResourceSearch } from './project-resource-search';

const frequentAsset: Asset = {
  id: 'frequent',
  name: '窗外场景',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 100,
  status: 'ready',
  tags: [],
  latestVersion: 2,
  contentUrl: '/v1/assets/frequent/versions/2/content',
};
const matchedAsset: Asset = {
  ...frequentAsset,
  id: 'matched',
  name: '主角立绘',
  latestVersion: 3,
  contentUrl: '/v1/assets/matched/versions/3/content',
};
const identity = (asset: Asset) => JSON.stringify([asset.id, asset.latestVersion]);
const signIn = (id: string) =>
  persistAuthSession({ user: { id, role: 'user', createdAt: '2026-01-01T00:00:00Z' } });
const projectId = 'mention-frequency-project';
const userId = 'mention-frequency-user';
const usageKey = mentionUsageKey(userId, projectId);

afterEach(() => {
  cleanup();
  clearAuthSession();
  localStorage.clear();
});

describe('视频节点 @ 常用资源', () => {
  it('旧文件名和迟到的同版本目录记录不覆盖来源标题，搜索和预览行保持一致', async () => {
    signIn(userId);
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const file = { ...frequentAsset, name: '旧文件.png' };
    const props = {
      nodeId: 'video',
      frequentMentionsProjectId: projectId,
      assets: [file],
      resourceRefs: [
        {
          id: 'connected:frequent',
          assetId: file.id,
          name: file.name,
          assetVersion: 2,
          mediaType: file.mediaType,
        },
      ],
      onDocumentChange,
    };
    const renderEditor = (title: string) => (
      <ResourceMentionEditor
        {...props}
        connectedAssets={[
          {
            ...file,
            assetVersion: 2,
            sourceNodeId: 'source',
            referenceName: file.name,
            sourceDisplayName: title,
          },
        ]}
      />
    );
    const view = render(renderEditor('初始标题'));
    await user.type(screen.getByRole('textbox'), '@');
    view.rerender(renderEditor('上传时的新标题'));
    expect(screen.getByRole('article', { name: /上传时的新标题/ })).toBeVisible();
    const option = screen.getByRole('option', { name: /上传时的新标题.*v2/ });
    expect(screen.queryByRole('option', { name: /^旧文件/ })).toBeNull();
    await user.click(option);
    expect(onDocumentChange.mock.lastCall?.[1]).toMatchObject({
      sourceNodeId: 'source',
      mention: { assetVersion: 2, label: file.name, entityName: '上传时的新标题' },
    });
  });

  it('成功选择才记录频次，在同项目的另一节点重新打开时恢复', async () => {
    signIn(userId);
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const first = render(
      <ResourceMentionEditor
        nodeId="first-video"
        frequentMentionsProjectId={projectId}
        assets={[frequentAsset]}
        onDocumentChange={onDocumentChange}
      />,
    );
    await user.type(screen.getByRole('textbox'), '@');
    expect(screen.queryByText('常用', { exact: true })).not.toBeInTheDocument();
    expect(readMentionUsage(usageKey).size).toBe(0);
    await user.click(screen.getByRole('option', { name: /窗外场景.*v2/ }));
    expect(onDocumentChange.mock.lastCall?.[1].mention).toMatchObject({
      assetId: frequentAsset.id,
      assetVersion: 2,
    });
    expect(readMentionUsage(usageKey).get(identity(frequentAsset))?.count).toBe(1);
    expect(localStorage.getItem(usageKey)).not.toContain(frequentAsset.name);
    expect(localStorage.getItem(usageKey)).not.toContain(frequentAsset.contentUrl);
    first.unmount();

    render(
      <ResourceMentionEditor
        nodeId="second-video"
        frequentMentionsProjectId={projectId}
        assets={[frequentAsset]}
      />,
    );
    await user.type(screen.getByRole('textbox'), '@');
    expect(screen.getByText('常用', { exact: true })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(readMentionUsage(usageKey).get(identity(frequentAsset))?.count).toBe(1);
  });

  it('前文命中与常用同屏，同一版本只显示一次，键盘可选择常用项', async () => {
    signIn(userId);
    recordMentionUsage(usageKey, identity(frequentAsset));
    recordMentionUsage(usageKey, identity(matchedAsset));
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const search: ProjectResourceSearch = async ({ page }) => ({
      assets: [matchedAsset],
      total: 1,
      page,
      pageSize: 50,
    });
    render(
      <ResourceMentionEditor
        nodeId="video"
        frequentMentionsProjectId={projectId}
        assets={[frequentAsset]}
        onDocumentChange={onDocumentChange}
        onSearchProjectResources={search}
      />,
    );
    await user.type(screen.getByRole('textbox'), '主角@');
    const results = screen.getByRole('listbox', { name: '选择资源' });
    await within(results).findByText('常用', { exact: true });
    expect(within(results).getByText('优先匹配')).toBeInTheDocument();
    const options = within(results).getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAccessibleName(/主角立绘.*v3/);
    expect(options[1]).toHaveAccessibleName(/窗外场景.*v2/);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onDocumentChange.mock.lastCall?.[1]).toMatchObject({
      mention: { assetId: frequentAsset.id, assetVersion: 2 },
      projectAsset: frequentAsset,
    });
    expect(readMentionUsage(usageKey).get(identity(frequentAsset))?.count).toBe(2);
  });

  it.each([
    ['另一个账户', `${userId}-other`, projectId],
    ['另一个项目', userId, `${projectId}-other`],
    ['其他编辑器', userId, undefined],
  ] as const)('%s不读取视频节点原项目的频次', async (_label, account, scope) => {
    recordMentionUsage(usageKey, identity(frequentAsset));
    signIn(account);
    const user = userEvent.setup();
    render(
      <ResourceMentionEditor
        nodeId="video"
        frequentMentionsProjectId={scope}
        assets={[frequentAsset]}
      />,
    );
    await user.type(screen.getByRole('textbox'), '@');
    expect(screen.getByRole('option', { name: /窗外场景.*v2/ })).toBeEnabled();
    expect(screen.queryByText('常用', { exact: true })).not.toBeInTheDocument();
  });
});
