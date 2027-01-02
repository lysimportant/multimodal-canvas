import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  renderPromptDocument,
  canvasDocumentSchema,
  type Asset,
  type CanvasDocument,
  type PromptDocument,
  type PromptMention,
  type RunRecord,
} from '@multimodal-canvas/domain';

import type { WorkflowCanvasProps } from './workspace/WorkflowCanvas';
import {
  collectConnectedPromptAssets,
  createConnectedResourceReferenceId,
} from './workspace/connected-prompt-assets';
import { TextPromptEditor } from './TextPromptEditor';
import { INLINE_REFERENCE, readInlinePrompt, selectInlinePrompt } from './InlinePromptInput';

/** 只替换画布布局，保留 App 状态、连线回调和真实提示词编辑器。 */
const view = vi.hoisted(() => ({ canvas: null as WorkflowCanvasProps | null }));
vi.mock('./workspace/WorkflowCanvas', () => ({
  WorkflowCanvas: (props: WorkflowCanvasProps) => {
    const [referencePickActive, setReferencePickActive] = useState(false);
    view.canvas = props;
    const target = props.nodes.find((node) => node.id === 'video-target');
    return target ? (
      <TextPromptEditor
        nodeId={target.id}
        value={target.data.prompt ?? ''}
        promptDocument={target.data.promptDocument}
        resourceRefs={target.data.resourceRefs}
        assets={props.assets}
        connectedAssets={collectConnectedPromptAssets(
          target.id,
          props.nodes,
          props.edges,
          props.assets,
        )}
        onConnectedResourceRename={(assetId, name, assetVersion) =>
          props.onConnectedResourceRename?.(assetId, name, target.id, assetVersion)
        }
        onResourceRemove={(resource, document) =>
          props.onResourceRemove?.(resource, document, target.id)
        }
        onResourceAttach={(asset) => props.onResourceAttach?.(asset, target.id)}
        referencePickActive={referencePickActive}
        onReferencePickToggle={() => setReferencePickActive((active) => !active)}
        onUploadResource={props.onUploadResource}
        onDocumentChange={(document, selection) =>
          props.onPromptDocumentChange?.(document, target.id, selection)
        }
        ariaLabel="提示词"
      />
    ) : null;
  },
}));
vi.mock('./workspace/ResourcePanel', () => ({ ResourcePanel: () => null }));

import { App } from './App';
import * as auth from './auth-client';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from './state/workspace-preferences';

/** 合成资源目录的最新版本故意高于节点回显，防止别名同步改用最新内容。 */
const image: Asset = {
  id: 'image-six',
  name: '图片生成节点 6',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 10,
  status: 'ready',
  tags: [],
  latestVersion: 9,
  contentUrl: '/v1/assets/image-six/versions/9/content',
};
/** 现有引用携带自定义绑定，用于验证改名不会重建其他提及。 */
const mansui: PromptMention = {
  type: 'mention',
  mentionId: 'mention-mansui',
  assetId: 'image-mansui',
  label: '角色图',
  entityName: '满穗',
  mediaType: 'image',
  assetVersion: 4,
  binding: { entityName: '满穗', scope: 'scene', note: '保留用户设定' },
};
/** 未连线的已有引用也必须原样保留。 */
const jar: PromptMention = {
  type: 'mention',
  mentionId: 'mention-jar',
  assetId: 'image-jar',
  label: '道具图',
  entityName: '陶缸',
  mediaType: 'image',
  assetVersion: 1,
};
/** 测试项目只存在于内存中。 */
const project = {
  id: 'mention-sync-project',
  name: '引用测试',
  createdAt: '2026-09-29T00:00:00.000Z',
  updatedAt: '2026-09-29T00:00:00.000Z',
};
/** 不含凭据的合成会话。 */
const session: auth.StoredAuthSession = {
  user: { id: 'mention-sync-user', role: 'admin', createdAt: project.createdAt },
  expiresAt: '2099-01-01T00:00:00.000Z',
};
/** 每项测试独立维护的模拟画布及请求记录。 */
let canvas: CanvasDocument;
let catalogImage: Asset;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
/** 未声明请求必须导致测试失败，即使界面捕获了请求异常。 */
let unexpectedRequests: string[];
/** 来源运行只从合成只读快照恢复，不通过节点编辑注入，便于检查打开时零保存。 */
let archivedRuns: RunRecord[];
let deletedOutputs: string[];
/** 仅提交投影用例允许一次合成 400，不创建运行或访问真实 Provider。 */
let allowRejectedSubmission: boolean;
/** 仅为本文件会实际展示的冻结图片版本提供缩略图，其他资源请求继续失败。 */
const thumbnailPaths = new Set([
  `/v1/assets/${image.id}/versions/1/derivatives/thumbnail`,
  `/v1/assets/${image.id}/versions/2/derivatives/thumbnail`,
  `/v1/assets/${image.id}/versions/9/derivatives/thumbnail`,
  `/v1/assets/${mansui.assetId}/versions/4/derivatives/thumbnail`,
  `/v1/assets/${jar.assetId}/versions/${jar.assetVersion}/derivatives/thumbnail`,
]);

/** 构造两张上游图片；节点 6 的标题始终不改名。 */
function initialCanvas(): CanvasDocument {
  return {
    revision: 1,
    nodes: [
      {
        id: 'image-node-six',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: image.name,
          mediaType: 'image',
          mode: 'generate',
        },
      },
      {
        id: 'image-node-mansui',
        type: 'image',
        position: { x: 0, y: 200 },
        data: {
          label: '满穗图片',
          mediaType: 'image',
          mode: 'generate',
        },
      },
      {
        id: 'video-target',
        type: 'video',
        position: { x: 400, y: 0 },
        data: {
          label: '视频生成节点',
          mediaType: 'video',
          mode: 'generate',
          videoMode: 'omni_reference',
          promptDocument: {
            version: 1,
            blocks: [
              { type: 'text', text: '良看向' },
              mansui,
              { type: 'text', text: '，把' },
              jar,
              { type: 'text', text: '递给良。备注：图片生成节点 6。' },
            ],
          },
          resourceRefs: [
            {
              id: 'retained-ref',
              assetId: jar.assetId,
              mediaType: 'image',
              name: '陶缸',
              assetVersion: 1,
            },
          ],
        },
      },
    ],
    edges: [
      {
        id: 'mansui-input',
        sourceNodeId: 'image-node-mansui',
        targetNodeId: 'video-target',
        sourceHandle: 'output:image',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  };
}

/** 复现旧别名无版本、正文全是 text 的保存状态；两张图片来源都由成功运行恢复。 */
function restoreLegacyCanvas(): void {
  const target = canvas.nodes[2];
  target.data.videoMode = 'first_last_frame';
  target.data.promptDocument = {
    version: 1,
    blocks: [{ type: 'text', text: '良站在窗前，良转身' }],
  };
  target.data.resourceRefs!.push({
    id: `connected:${image.id}`,
    assetId: image.id,
    mediaType: 'image',
    name: '良',
  });
  canvas.edges = canvas.nodes.slice(0, 2).map((node, index) => ({
    id: `input-${node.id}`,
    sourceNodeId: node.id,
    targetNodeId: target.id,
    sourceHandle: 'output:image',
    targetHandle: index === 0 ? 'input:firstFrame' : 'input:lastFrame',
    order: 0,
  }));
  archivedRuns = canvas.nodes.slice(0, 2).map((node, index) => ({
    id: `restored-${node.id}`,
    projectId: project.id,
    targetNodeId: node.id,
    status: 'succeeded',
    progress: 100,
    attempt: 1,
    provider: 'mock',
    modelAlias: 'synthetic-image',
    snapshot: {
      projectId: project.id,
      canvasRevision: canvas.revision,
      targetNodeId: node.id,
      modelAlias: 'synthetic-image',
      parameters: {},
      submittedAt: project.createdAt,
      nodes: [node],
      edges: [],
      inputs: [],
    },
    result: {
      provider: 'mock',
      summary: '合成成功结果',
      targetNodeId: node.id,
      mediaType: 'image',
      inputCount: 0,
      simulated: true,
      asset: { assetId: index === 0 ? image.id : mansui.assetId, version: index === 0 ? 1 : 4 },
    },
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  }));
}

/** 等待来源回显及投影完成，不触发画布编辑或显式保存。 */
async function openLegacyEditor() {
  const app = render(<App />);
  await screen.findByRole('textbox', { name: '提示词' });
  await waitFor(() => {
    expect(view.canvas?.nodes[0].data.resultAsset?.version).toBe(1);
    expect(document.querySelectorAll('.resource-mention-token')).toHaveLength(2);
  });
  return app;
}

/** 读取可见普通正文，textarea 与内联编辑器都不把引用占位算作正文文字。 */
function promptText(): string {
  return readInlinePrompt(screen.getByRole('textbox', { name: '提示词' })).replaceAll(
    INLINE_REFERENCE,
    '',
  );
}

/** 只允许内存查询、预览授权和模拟画布保存；生成、资产写入及未声明请求全部拒绝。 */
function installApi() {
  fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost',
    ).pathname;
    const method = init?.method ?? 'GET';
    if (path === '/v1/auth/me' && method === 'GET') return Response.json(session);
    if (path === '/v1/account/newapi' && method === 'GET')
      return Response.json({ error: '合成账号未绑定 New API' }, { status: 404 });
    // 提供合成目录，避免新建节点因缺少模型触发与引用测试无关的账号同步。
    if (path === '/v1/models')
      return Response.json({
        models: ['text', 'image', 'audio', 'video'].map((type) => ({
          id: 'synthetic-' + type,
          name: type,
          mediaTypes: [type],
        })),
      });
    if (path === '/v1/settings/ai') return Response.json({ settings: { defaultModels: {} } });
    if (path.endsWith('/models/defaults')) return Response.json({ defaults: {} });
    if (path === '/v1/prompt-skills') return Response.json({ skills: [] });
    if (path === '/v1/assets' && method === 'GET') return Response.json({ assets: [catalogImage] });
    if (
      [image.id, mansui.assetId].some((id) => path === '/v1/assets/' + id + '/access-url') &&
      method === 'POST'
    ) {
      const { version } = JSON.parse(String(init?.body));
      return Response.json({
        url: `${path.slice(0, -'/access-url'.length)}/versions/${version}/content`,
      });
    }
    if (path === '/v1/projects' && method === 'GET') return Response.json({ projects: [project] });
    if (path === '/v1/projects/' + project.id) return Response.json({ project });
    if (path.endsWith('/canvas') && method === 'GET') return Response.json({ canvas });
    if (path.endsWith('/canvas') && method === 'PATCH') {
      canvas = { ...JSON.parse(String(init?.body)), revision: canvas.revision + 1 };
      return Response.json({ canvas });
    }
    if (path.endsWith('/runs') && method === 'GET')
      return Response.json({ runs: archivedRuns, deletedAssetIds: deletedOutputs });
    if (/^\/v1\/nodes\/[^/]+\/runs$/.test(path) && method === 'POST' && allowRejectedSubmission) {
      return Response.json({ error: '合成拒绝，不创建任务' }, { status: 400 });
    }
    // 旧素材可在运行历史回填前触发预览。缩略图 404 本身不能作为删节点的依据。
    if (
      method === 'GET' &&
      deletedOutputs.includes(mansui.assetId) &&
      path === `/v1/assets/${mansui.assetId}/versions/1/derivatives/thumbnail`
    )
      return Response.json({ error: 'asset not found' }, { status: 404 });
    if (method === 'GET' && thumbnailPaths.has(path)) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { 'content-type': 'image/png' },
      });
    }
    unexpectedRequests.push(method + ' ' + path);
    throw new Error('禁止测试请求：' + method + ' ' + path);
  });
  vi.stubGlobal('fetch', fetchMock);
}

beforeAll(async () => {
  // 与 App.test.tsx 一致，预加载真实工作区，避免首次编译占用界面查找的等待时间。
  await Promise.all([import('./AppRouteShell'), import('./CanvasApplication')]);
});

beforeEach(() => {
  window.history.replaceState(null, '', '/projects/' + project.id);
  window.localStorage.clear();
  auth.clearAuthSession();
  auth.persistAuthSession(session);
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  vi.spyOn(auth, 'fetchCurrentSession').mockResolvedValue(session);
  vi.spyOn(auth, 'openAuthEventStream').mockResolvedValue(undefined);
  canvas = initialCanvas();
  catalogImage = image;
  unexpectedRequests = [];
  archivedRuns = [];
  deletedOutputs = [];
  allowRejectedSubmission = false;
  view.canvas = null;
  installApi();
});
afterEach(() => {
  cleanup();
  auth.clearAuthSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  expect(unexpectedRequests).toEqual([]);
});

it('恢复运行后移除当前结果被删除的节点，保留已换新结果的节点、下游正文与其余连线', async () => {
  restoreLegacyCanvas();
  deletedOutputs = [mansui.assetId];
  canvas.nodes[0].data.assetId = mansui.assetId;
  canvas.nodes[0].data.contentUrl = `/v1/assets/${mansui.assetId}/versions/1/content`;
  render(<App />);
  await screen.findByRole('textbox', { name: '提示词' });
  await waitFor(() =>
    expect(canvas.nodes.map((node) => node.id)).toEqual(['image-node-six', 'video-target']),
  );
  expect(view.canvas?.nodes[0].data.resultAsset?.assetId).toBe(image.id);
  expect(canvas.nodes[0].data.assetId).toBeUndefined();
  expect(canvas.edges).toMatchObject([
    { sourceNodeId: 'image-node-six', targetNodeId: 'video-target' },
  ]);
  expect(canvas.nodes[1].data.promptDocument?.blocks).toEqual([
    { type: 'text', text: '良站在窗前，良转身' },
  ]);
  expect(JSON.stringify(canvas)).not.toContain(mansui.assetId);
  expect(canvas.revision).toBe(2);
});

/** 目录文件名与节点标题不同；节点回显固定 v2 而目录最新版为 v9。 */
function setFileNamedSource() {
  const source = canvas.nodes[0];
  catalogImage = { ...image, name: '2.png' };
  source.data = {
    ...source.data,
    label: '原始来源节点',
    mode: 'source',
    assetId: image.id,
    mimeType: image.mimeType,
    contentUrl: '/v1/assets/image-six/versions/2/content',
  };
  return {
    source: source.id,
    target: canvas.nodes[2].id,
    sourceHandle: 'output:image',
    targetHandle: 'input:referenceImage',
  };
}

describe('视频手动连线名称继承', () => {
  it.each([
    ['先改名再连线', true, false, false],
    ['先连线再改名', false, false, false],
    ['已有裸连线', false, true, false],
    ['旧连线保存了默认文件名', false, true, true],
  ])(
    '%s：引用行和打开的预览跟随节点，固定版本、正文和连线保持不变',
    async (_scenario, renameFirst, hasExistingEdge, hasSavedName) => {
      const connection = setFileNamedSource();
      const target = canvas.nodes[2];
      if (hasExistingEdge) {
        canvas.edges.push({
          id: 'manual-reference',
          sourceNodeId: connection.source,
          targetNodeId: connection.target,
          sourceHandle: connection.sourceHandle,
          targetHandle: connection.targetHandle,
          order: 1,
        });
      }
      if (hasSavedName) {
        target.data.resourceRefs!.push({
          id: 'ordered:' + createConnectedResourceReferenceId(connection.source, image.id),
          name: '2.png',
          assetId: image.id,
          assetVersion: 2,
          mediaType: 'image',
        });
      }
      const before = structuredClone(target.data);
      render(<App />);
      await screen.findByRole('textbox', { name: '提示词' });
      await waitFor(() => expect(view.canvas?.assets).toContainEqual(catalogImage));
      const renameSource = (label: string) =>
        act(() => view.canvas!.onNodeLabelChange!(connection.source, label));

      if (renameFirst) renameSource('首次改名');
      if (!hasExistingEdge) act(() => view.canvas!.onConnect(connection));
      const edges = structuredClone(view.canvas!.edges);
      expect(edges.map((edge) => edge.targetHandle)).toEqual([
        'input:referenceImage',
        'input:referenceImage',
      ]);
      const initialName = renameFirst ? '首次改名' : '原始来源节点';
      const rowPrefix = `参考资源 ${hasSavedName ? 2 : 3}：`;
      expect(screen.getByRole('article', { name: rowPrefix + initialName })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '预览并命名 ' + initialName }));
      const dialog = screen.getByRole('dialog', { name: '资源预览' });
      const nameInput = within(dialog).getByRole('textbox', { name: '资源名称' });
      expect(nameInput).toHaveValue(initialName);

      renameSource('后续改名');
      expect(nameInput).toHaveValue('后续改名');
      fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
      expect(screen.getByRole('article', { name: rowPrefix + '后续改名' })).toBeVisible();
      expect(screen.queryByRole('button', { name: '预览并命名 2.png' })).not.toBeInTheDocument();
      expect(view.canvas!.nodes[2].data.promptDocument).toEqual(before.promptDocument);
      expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(before.resourceRefs);
      expect(view.canvas!.edges).toEqual(edges);
      expect(
        collectConnectedPromptAssets(target.id, view.canvas!.nodes, edges, view.canvas!.assets),
      ).toContainEqual(
        expect.objectContaining({
          id: image.id,
          name: '2.png',
          assetVersion: 2,
          contentUrl: '/v1/assets/image-six/versions/2/content',
        }),
      );
    },
  );

  it.each([
    ['手动连线后主动保存别名', false],
    ['按钮添加后默认名跟随、再主动保存别名', true],
  ])('%s：来源改名不覆盖已保存的独立别名', async (_scenario, attach) => {
    const connection = setFileNamedSource();
    render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    await waitFor(() => expect(view.canvas?.assets).toContainEqual(catalogImage));
    if (attach) {
      const button = screen.getByRole('button', { name: '添加参考资料' });
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      // 画布布局已替换；用与真实拾取相同的回调选择来源节点。
      await act(async () => {
        await view.canvas!.onAddNodeReference!(connection.source, connection.target);
      });
      expect(view.canvas!.nodes[2].data.resourceRefs?.at(-1)).toMatchObject({
        name: '原始来源节点',
        attached: true,
        assetId: image.id,
        assetVersion: 2,
      });
    } else {
      act(() => view.canvas!.onConnect(connection));
    }
    const edges = structuredClone(view.canvas!.edges);
    const document = structuredClone(view.canvas!.nodes[2].data.promptDocument);
    if (attach) {
      const refs = view.canvas!.nodes[2].data.resourceRefs!;
      act(() => view.canvas!.onResourceReorder!(refs, connection.target));
      const orderedRefs = structuredClone(view.canvas!.nodes[2].data.resourceRefs!);
      const sourceRefId =
        'ordered:' + createConnectedResourceReferenceId(connection.source, image.id);
      expect(orderedRefs.at(-1)?.id).toBe(sourceRefId);
      act(() => view.canvas!.onNodeLabelChange!(connection.source, '添加后来源新名称'));
      expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(
        orderedRefs.map((ref) =>
          ref.id === sourceRefId ? { ...ref, name: '添加后来源新名称' } : ref,
        ),
      );
    }
    const nameBeforeAlias = attach ? '添加后来源新名称' : '原始来源节点';
    fireEvent.click(screen.getByRole('button', { name: '预览并命名 ' + nameBeforeAlias }));
    let dialog = screen.getByRole('dialog', { name: '资源预览' });
    const nameInput = within(dialog).getByRole('textbox', { name: '资源名称' });
    expect(nameInput).toHaveValue(nameBeforeAlias);
    fireEvent.change(nameInput, {
      target: { value: '视频独立别名' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存名称' }));
    const refs = structuredClone(view.canvas!.nodes[2].data.resourceRefs);
    expect(refs?.at(-1)).toMatchObject({ name: '视频独立别名', assetVersion: 2 });

    act(() => view.canvas!.onNodeLabelChange!(connection.source, '来源节点新名称'));
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(refs);
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(document);
    expect(view.canvas!.edges).toEqual(edges);
    fireEvent.click(screen.getByRole('button', { name: '预览并命名 视频独立别名' }));
    dialog = screen.getByRole('dialog', { name: '资源预览' });
    expect(within(dialog).getByRole('textbox', { name: '资源名称' })).toHaveValue('视频独立别名');
  });
});

describe('连线资源别名同步到提示词', () => {
  it('打开旧别名仅投影不保存，直接编辑即保存固定 v1，保留首尾帧模式和两条连线', async () => {
    restoreLegacyCanvas();
    const before = structuredClone(canvas);
    await openLegacyEditor();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(canvas).toEqual(before);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
    const persisted = view.canvas!.nodes.find((node) => node.id === 'video-target')!;
    expect(persisted.data.promptDocument).toEqual(before.nodes[2].data.promptDocument);
    expect(persisted.data.resourceRefs).toEqual(before.nodes[2].data.resourceRefs);
    const edges = structuredClone(view.canvas!.edges);
    const user = userEvent.setup();
    const editor = screen.getByRole('textbox', { name: '提示词' });
    editor.focus();
    selectInlinePrompt(editor, readInlinePrompt(editor).length);
    await user.keyboard('。');
    const edited = view.canvas!.nodes.find((node) => node.id === 'video-target')!;
    expect(edited.data.videoMode).toBe('first_last_frame');
    expect(view.canvas!.edges).toEqual(edges);
    expect(edited.data.promptDocument!.blocks.filter((block) => block.type === 'mention')).toEqual([
      expect.objectContaining({
        entityName: '良',
        assetId: image.id,
        assetVersion: 1,
        inline: true,
      }),
      expect.objectContaining({
        entityName: '良',
        assetId: image.id,
        assetVersion: 1,
        inline: true,
      }),
    ]);
    expect(edited.data.resourceRefs).toEqual([
      {
        ...before.nodes[2].data.resourceRefs![1],
        id: createConnectedResourceReferenceId('image-node-six', image.id),
        assetVersion: 1,
      },
      {
        id: createConnectedResourceReferenceId('image-node-mansui', mansui.assetId),
        assetId: mansui.assetId,
        mediaType: 'image',
        name: '满穗图片',
        assetVersion: 4,
      },
    ]);
    expect(promptText()).toBe('良站在窗前，良转身。');
    expect(renderPromptDocument(edited.data.promptDocument!)).toBe(promptText());
    await waitFor(() =>
      expect(canvas.nodes[2].data.promptDocument).toEqual(edited.data.promptDocument),
    );
    expect(canvas.nodes[2].data.resourceRefs).toEqual(edited.data.resourceRefs);
  });

  it.each(['unlink', 'plain'] as const)(
    '明确%s后保存引用状态，刷新不复活旧别名',
    async (action) => {
      restoreLegacyCanvas();
      const app = await openLegacyEditor();
      const text = '良站在窗前，良转身';
      const edges = structuredClone(view.canvas!.edges);
      const removedEdge = edges.find((edge) => edge.source === 'image-node-six')!;
      const retainedEdges = edges.filter((edge) => edge.id !== removedEdge.id);
      const originalRefs = structuredClone(view.canvas!.nodes[2].data.resourceRefs);
      const persistedEdges = structuredClone(canvas.edges);
      const retainedPersistedEdges = persistedEdges.filter(
        (edge) => edge.sourceNodeId !== 'image-node-six',
      );
      if (action === 'unlink') fireEvent.click(screen.getByRole('button', { name: '删除 良' }));
      else
        act(() =>
          view.canvas!.onPromptDocumentChange!(
            { version: 1, blocks: [{ type: 'text', text }] },
            'video-target',
          ),
        );
      expect(document.querySelectorAll('.resource-mention-token')).toHaveLength(0);
      if (action === 'unlink') {
        await waitFor(() =>
          expect(
            canvas.nodes[2].data.resourceRefs?.some((reference) => reference.assetId === image.id),
          ).toBe(false),
        );
        expect(view.canvas!.edges).toEqual(retainedEdges);
        expect(canvas.edges).toEqual(retainedPersistedEdges);
        expect(view.canvas!.nodes.map((node) => node.id)).toEqual([
          'image-node-six',
          'image-node-mansui',
          'video-target',
        ]);

        act(() => view.canvas!.onUndoCanvas?.());
        expect(view.canvas!.edges).toEqual(edges);
        expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(originalRefs);
        act(() => view.canvas!.onRedoCanvas?.());
        expect(view.canvas!.edges).toEqual(retainedEdges);
        expect(
          view.canvas!.nodes[2].data.resourceRefs?.some(
            (reference) => reference.assetId === image.id,
          ),
        ).toBe(false);
      } else {
        await waitFor(() =>
          expect(canvas.nodes[2].data.resourceRefs).toContainEqual({
            id: createConnectedResourceReferenceId('image-node-six', image.id),
            assetId: image.id,
            mediaType: 'image',
            name: '良',
            assetVersion: 1,
          }),
        );
        expect(view.canvas!.edges).toEqual(edges);
        expect(screen.getByRole('button', { name: '预览并命名 良' })).toBeVisible();
        expect(canvas.nodes[2].data.resourceRefs?.some((reference) => reference.attached)).toBe(
          false,
        );
      }
      expect(canvas.nodes[2].data.promptDocument!.blocks).toEqual([{ type: 'text', text }]);
      app.unmount();
      view.canvas = null;
      render(<App />);
      await screen.findByRole('textbox', { name: '提示词' });
      await waitFor(() => expect(view.canvas?.nodes[0].data.resultAsset?.version).toBe(1));
      expect(promptText()).toBe(text);
      expect(document.querySelectorAll('.resource-mention-token')).toHaveLength(0);
      expect(view.canvas!.edges).toEqual(action === 'unlink' ? retainedEdges : edges);
      expect(
        view.canvas!.nodes[2].data.resourceRefs?.some(
          (reference) => reference.assetId === image.id,
        ),
      ).toBe(action === 'plain');
    },
  );

  it('不编辑不改名直接提交采用投影 v1，合成 400 不保存项目或重发', async () => {
    restoreLegacyCanvas();
    const before = structuredClone(canvas);
    allowRejectedSubmission = true;
    await openLegacyEditor();
    act(() =>
      view.canvas!.onRunNode(
        view.canvas!.nodes.find((node) => node.id === 'video-target')!,
        'sameNode',
      ),
    );
    await screen.findByText('合成拒绝，不创建任务');
    const posts = fetchMock.mock.calls.filter(
      ([input, init]) => String(input).endsWith('/video-target/runs') && init?.method === 'POST',
    );
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0][1]?.body)) as { promptDocument: PromptDocument };
    expect(renderPromptDocument(body.promptDocument)).toBe('良站在窗前，良转身');
    expect(body.promptDocument.blocks.filter((block) => block.type === 'mention')).toEqual([
      expect.objectContaining({ entityName: '良', assetId: image.id, assetVersion: 1 }),
      expect.objectContaining({ entityName: '良', assetId: image.id, assetVersion: 1 }),
    ]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
    expect(canvas).toEqual(before);
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(before.nodes[2].data.promptDocument);
  });

  it.each([false, true])(
    '保存良只更新别名，不绑定普通文字并保留其它引用、冻结版本和两条连线（已有别名：%s）',
    async (alreadyNamed) => {
      const target = canvas.nodes[2];
      if (alreadyNamed)
        target.data.resourceRefs!.push({
          id: 'connected:' + image.id,
          assetId: image.id,
          mediaType: 'image',
          name: '旧别名',
          assetVersion: 2,
        });
      const originalDocument = structuredClone(target.data.promptDocument!);
      const originalRefs = structuredClone(target.data.resourceRefs);
      const originalText = renderPromptDocument(originalDocument);
      const app = render(<App />);
      await screen.findByRole('textbox', { name: '提示词' });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '打开项目集合' })).toBeEnabled(),
      );
      act(() =>
        view.canvas!.onNodesChange(
          view
            .canvas!.nodes.filter((node) => node.type === 'image')
            .map((node) => ({
              type: 'replace' as const,
              id: node.id,
              item: {
                ...node,
                data: {
                  ...node.data,
                  resultAsset:
                    node.id === 'image-node-six'
                      ? {
                          assetId: image.id,
                          version: 2,
                          contentUrl: '/v1/assets/image-six/versions/2/content',
                          mimeType: 'image/png',
                        }
                      : { assetId: mansui.assetId, version: 4 },
                },
              },
            })),
        ),
      );
      const originalSource = structuredClone(view.canvas!.nodes[0].data);
      act(() =>
        view.canvas!.onConnect({
          source: 'image-node-six',
          target: target.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:referenceImage',
        }),
      );
      expect(view.canvas!.edges).toHaveLength(2);
      const edges = structuredClone(view.canvas!.edges);
      fireEvent.click(
        screen.getByRole('button', {
          name: '预览并命名 ' + (alreadyNamed ? '旧别名' : image.name),
        }),
      );
      const dialog = screen.getByRole('dialog', { name: '资源预览' });
      fireEvent.change(within(dialog).getByRole('textbox', { name: '资源名称' }), {
        target: { value: '良' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: '保存名称' }));

      const renamed = view.canvas!.nodes.find((node) => node.id === target.id)!;
      const document = renamed.data.promptDocument!;
      const mentions = document.blocks.filter(
        (block): block is PromptMention => block.type === 'mention' && block.assetId === image.id,
      );
      expect(mentions).toEqual([]);
      expect(document).toEqual(originalDocument);
      expect(document.blocks).toContainEqual(mansui);
      expect(document.blocks).toContainEqual(jar);
      expect(renderPromptDocument(document)).toBe(originalText);
      expect(renamed.data.prompt).toBe(target.data.prompt);
      expect(renamed.data.videoMode).toBe('omni_reference');
      expect(renamed.data.resourceRefs).toContainEqual({
        id: alreadyNamed
          ? 'connected:' + image.id
          : createConnectedResourceReferenceId('image-node-six', image.id),
        assetId: image.id,
        mediaType: 'image',
        name: '良',
        assetVersion: 2,
      });
      expect(view.canvas!.nodes[0].data).toEqual(originalSource);
      expect(view.canvas!.edges).toEqual(edges);
      expect(promptText()).toBe(originalText);
      expect(
        [...globalThis.document.querySelectorAll('[data-inline-reference]')].map((token) =>
          token.getAttribute('aria-label'),
        ),
      ).toEqual(['引用 满穗', '引用 陶缸']);
      await waitFor(() =>
        expect(canvas.nodes.find((node) => node.id === target.id)?.data.resourceRefs).toEqual(
          renamed.data.resourceRefs,
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: '预览并命名 良' }));
      const previews = fetchMock.mock.calls.filter(([input]) =>
        String(input).endsWith('/' + image.id + '/access-url'),
      );
      expect(previews.length).toBeGreaterThan(0);
      expect(previews.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(
        previews.map(() => ({ version: 2 })),
      );
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '资源预览' })).getByRole('button', {
          name: '保存名称',
        }),
      );
      expect(
        fetchMock.mock.calls.filter(
          ([input, init]) => init?.method === 'POST' && !String(input).endsWith('/access-url'),
        ),
      ).toEqual([]);
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) => String(input).includes('/v1/assets/') && init?.method === 'PATCH',
        ),
      ).toBe(false);

      act(() => view.canvas!.onUndoCanvas?.());
      const undone = view.canvas!.nodes.find((node) => node.id === target.id)!;
      expect(undone.data.promptDocument).toEqual(originalDocument);
      expect(undone.data.resourceRefs).toEqual(originalRefs);
      expect(view.canvas!.edges).toEqual(edges);
      act(() => view.canvas!.onRedoCanvas?.());
      expect(view.canvas!.nodes.find((node) => node.id === target.id)?.data.promptDocument).toEqual(
        document,
      );
      await waitFor(() =>
        expect(canvas.nodes.find((node) => node.id === target.id)?.data.resourceRefs).toEqual(
          renamed.data.resourceRefs,
        ),
      );
      app.unmount();
      view.canvas = null;
      render(<App />);
      await screen.findByRole('textbox', { name: '提示词' });
      expect(view.canvas!.nodes.find((node) => node.id === target.id)?.data.promptDocument).toEqual(
        document,
      );
      expect(promptText()).toBe(originalText);
      expect(
        [...globalThis.document.querySelectorAll('[data-inline-reference]')].map((token) =>
          token.getAttribute('aria-label'),
        ),
      ).toEqual(['引用 满穗', '引用 陶缸']);
    },
  );
});

/** 只操作内存模拟项目，禁止创建真实任务、上传素材或修改 Provider。 */
describe('选区资源新建节点', () => {
  it.each(['text', 'image', 'audio', 'video'] as const)(
    '创建 %s 保留真实历史版本和来源选区，来源连线与新节点共用一次撤销',
    async (mediaType) => {
      restoreLegacyCanvas();
      await openLegacyEditor();
      act(() =>
        view.canvas!.onNodesChange([
          { type: 'select', id: 'image-node-six', selected: true },
          { type: 'select', id: 'image-node-mansui', selected: true },
        ]),
      );
      expect(view.canvas!.selectedNode).toBeNull();
      const sources = structuredClone(view.canvas!.nodes);
      const edges = structuredClone(view.canvas!.edges);
      const position = { x: 760, y: 80 };
      act(() => view.canvas!.onAddSelectionGenerateNode?.(mediaType, position));
      expect(view.canvas!.nodes).toHaveLength(sources.length + 1);
      const added = view.canvas!.nodes.at(-1)!;
      expect(added.position).toEqual(position);
      expect(added.selected).toBe(false);
      expect(added.data).toMatchObject({ mediaType, mode: 'generate' });
      if (mediaType === 'video') expect(added.data.videoMode).toBe('omni_reference');
      expect(added.data.resultAsset).toBeUndefined();
      expect(added.data.assetId).toBeUndefined();
      const mentions = added.data.promptDocument!.blocks.filter(
        (block) => block.type === 'mention',
      );
      expect(mentions.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
        [image.id, 1],
        [mansui.assetId, 4],
      ]);
      expect(added.data.prompt).toBe(renderPromptDocument(added.data.promptDocument!));
      expect(view.canvas!.nodes.slice(0, sources.length)).toEqual(sources);
      expect(view.canvas!.edges.slice(0, edges.length)).toEqual(edges);
      const createdEdges = view.canvas!.edges.slice(edges.length);
      expect(createdEdges).toHaveLength(2);
      expect(
        createdEdges.map(({ source, target, sourceHandle, targetHandle }) => ({
          source,
          target,
          sourceHandle,
          targetHandle,
        })),
      ).toEqual(
        sources.slice(0, 2).map((source) => ({
          source: source.id,
          target: added.id,
          sourceHandle: 'output:image',
          targetHandle: mediaType === 'video' ? 'input:referenceImage' : 'input:content',
        })),
      );
      expect(new Set(view.canvas!.edges.map((edge) => edge.id)).size).toBe(
        view.canvas!.edges.length,
      );
      expect(view.canvas!.selectedNode).toBeNull();
      await waitFor(() =>
        expect(canvas.nodes.at(-1)?.data.promptDocument).toEqual(added.data.promptDocument),
      );
      expect(canvasDocumentSchema.safeParse(canvas).success).toBe(true);
      expect(canvas.edges.filter((edge) => edge.targetNodeId === added.id)).toEqual(
        createdEdges.map((edge, order) => ({
          id: edge.id,
          sourceNodeId: edge.source,
          targetNodeId: edge.target,
          sourceHandle: edge.sourceHandle,
          targetHandle: edge.targetHandle,
          order,
        })),
      );
      expect(
        fetchMock.mock.calls.filter(
          ([input, init]) => init?.method === 'POST' && String(input).endsWith('/runs'),
        ),
      ).toEqual([]);
      act(() => view.canvas!.onUndoCanvas?.());
      expect(view.canvas!.nodes).toEqual(sources);
      expect(view.canvas!.edges).toEqual(edges);
      act(() => view.canvas!.onRedoCanvas?.());
      expect(view.canvas!.nodes.at(-1)?.data.promptDocument).toEqual(added.data.promptDocument);
      expect(view.canvas!.nodes.slice(0, sources.length)).toEqual(sources);
      expect(view.canvas!.edges).toEqual([...edges, ...createdEdges]);
    },
  );

  it.each(['text', 'image', 'audio', 'video'] as const)(
    '混合文字、图片、音频、视频来源连接到 %s 的合法输入口',
    async (mediaType) => {
      restoreLegacyCanvas();
      await openLegacyEditor();
      const template = view.canvas!.nodes[0];
      const extraSources = (['text', 'audio', 'video'] as const).map((sourceType, index) => ({
        ...template,
        id: 'mixed-source-' + sourceType,
        selected: true,
        position: { x: 0, y: 400 + index * 200 },
        data: {
          label: sourceType + '来源',
          mediaType: sourceType,
          mode: 'source' as const,
          assetId: 'mixed-asset-' + sourceType,
          contentUrl: '/v1/assets/mixed-asset-' + sourceType + '/versions/3/content',
        },
      }));
      act(() =>
        view.canvas!.onNodesChange([
          { type: 'select', id: template.id, selected: true },
          ...extraSources.map((source) => ({ type: 'add' as const, item: source })),
        ]),
      );
      const before = structuredClone(view.canvas!.nodes);
      act(() => view.canvas!.onAddSelectionGenerateNode?.(mediaType, { x: 900, y: 80 }));
      const added = view.canvas!.nodes.at(-1)!;
      expect(view.canvas!.nodes.slice(0, before.length)).toEqual(before);
      expect(
        added.data.promptDocument!.blocks.filter((block) => block.type === 'mention'),
      ).toHaveLength(4);
      const inputs = view.canvas!.edges.filter((edge) => edge.target === added.id);
      expect(
        inputs.map(({ source, sourceHandle, targetHandle }) => ({
          source,
          sourceHandle,
          targetHandle,
        })),
      ).toEqual([
        {
          source: template.id,
          sourceHandle: 'output:image',
          targetHandle: mediaType === 'video' ? 'input:referenceImage' : 'input:content',
        },
        {
          source: 'mixed-source-text',
          sourceHandle: 'output:text',
          targetHandle: mediaType === 'text' ? 'input:content' : 'input:prompt',
        },
        {
          source: 'mixed-source-audio',
          sourceHandle: 'output:audio',
          targetHandle:
            mediaType === 'text'
              ? 'input:transcript'
              : mediaType === 'video'
                ? 'input:audioTrack'
                : 'input:content',
        },
        {
          source: 'mixed-source-video',
          sourceHandle: 'output:video',
          targetHandle: 'input:content',
        },
      ]);
      await waitFor(() => expect(canvas.nodes.at(-1)?.id).toBe(added.id));
      expect(canvasDocumentSchema.safeParse(canvas).success).toBe(true);
      expect(canvas.edges.filter((edge) => edge.targetNodeId === added.id)).toHaveLength(4);
      expect(
        fetchMock.mock.calls.filter(
          ([input, init]) => init?.method === 'POST' && String(input).endsWith('/runs'),
        ),
      ).toEqual([]);
    },
  );

  it('同资产同版本只提及一次，但每个来源节点仍各自连线；不同版本不会合并', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    const source = view.canvas!.nodes[0];
    const duplicate = { ...source, id: 'duplicate-source', selected: true };
    const otherVersion = {
      ...source,
      id: 'other-version-source',
      selected: true,
      data: { ...source.data, resultAsset: { ...source.data.resultAsset!, version: 2 } },
    };
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'select', id: source.id, selected: true },
        { type: 'add', item: duplicate },
        { type: 'add', item: otherVersion },
      ]),
    );
    act(() => view.canvas!.onAddSelectionGenerateNode?.('image', { x: 900, y: 80 }));
    const added = view.canvas!.nodes.at(-1)!;
    expect(
      added.data
        .promptDocument!.blocks.filter((block) => block.type === 'mention')
        .map(({ assetId, assetVersion }) => [assetId, assetVersion]),
    ).toEqual([
      [image.id, 1],
      [image.id, 2],
    ]);
    const inputs = view.canvas!.edges.filter((edge) => edge.target === added.id);
    expect(inputs.map((edge) => edge.source)).toEqual([source.id, duplicate.id, otherVersion.id]);
    expect(new Set(inputs.map((edge) => edge.id)).size).toBe(3);
    await waitFor(() => expect(canvas.nodes.at(-1)?.id).toBe(added.id));
    expect(
      canvas.edges.filter((edge) => edge.targetNodeId === added.id).map((edge) => edge.order),
    ).toEqual([0, 1, 2]);
    expect(canvasDocumentSchema.safeParse(canvas).success).toBe(true);
  });

  it('选区包含空节点时不部分创建、不保存、不清空选择或已有文档', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'select', id: 'image-node-six', selected: true },
        { type: 'select', id: 'video-target', selected: true },
      ]),
    );
    const before = structuredClone(view.canvas!.nodes);
    const edges = structuredClone(view.canvas!.edges);
    const canUndo = view.canvas!.canUndo;
    act(() => view.canvas!.onAddSelectionGenerateNode?.('image', { x: 760, y: 0 }));
    expect(screen.getByText(/视频生成节点.*尚无资源/)).toBeInTheDocument();
    expect(view.canvas!.nodes).toEqual(before);
    expect(view.canvas!.edges).toEqual(edges);
    expect(view.canvas!.canUndo).toBe(canUndo);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
  });

  it('只取实时可见选区，不把收起批次的隐藏选中成员或未选节点带入引用', async () => {
    restoreLegacyCanvas();
    canvas.nodes.slice(0, 2).forEach((node, index) => {
      node.data.generationBatch = { id: 'test-batch', rootNodeId: 'image-node-six', index };
    });
    await openLegacyEditor();
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'select', id: 'image-node-six', selected: true },
        { type: 'select', id: 'image-node-mansui', selected: true },
      ]),
    );
    const before = structuredClone(view.canvas!.nodes);
    act(() => view.canvas!.onAddSelectionGenerateNode?.('text', { x: 900, y: 80 }));
    const mentions = view
      .canvas!.nodes.at(-1)!
      .data.promptDocument!.blocks.filter((block) => block.type === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ assetId: image.id, assetVersion: 1 });
    expect(
      view
        .canvas!.edges.filter((edge) => edge.target === view.canvas!.nodes.at(-1)!.id)
        .map((edge) => edge.source),
    ).toEqual(['image-node-six']);
    expect(view.canvas!.nodes.slice(0, before.length)).toEqual(before);
    act(() => view.canvas!.onUndoCanvas?.());
    const expanded = { ...before[0], data: { ...before[0].data, generationBatchExpanded: true } };
    act(() => view.canvas!.onNodesChange([{ type: 'replace', id: expanded.id, item: expanded }]));
    act(() => view.canvas!.onAddSelectionGenerateNode?.('text', { x: 900, y: 80 }));
    expect(
      view
        .canvas!.nodes.at(-1)!
        .data.promptDocument!.blocks.filter((block) => block.type === 'mention'),
    ).toHaveLength(2);
  });

  it('取消选择后调用旧菜单回调也不引用过期选区，普通单节点创建保持独占选择', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    act(() =>
      view.canvas!.onNodesChange([{ type: 'select', id: 'image-node-six', selected: true }]),
    );
    const create = view.canvas!.onAddSelectionGenerateNode;
    act(() => view.canvas!.onClearNodeSelection());
    const before = structuredClone(view.canvas!.nodes);
    act(() => create?.('text', { x: 760, y: 0 }));
    expect(view.canvas!.nodes).toEqual(before);
    expect(screen.getByText('请先选择可见的资源节点')).toBeInTheDocument();
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[0]));
    act(() => view.canvas!.onAddGenerateNode('text', { x: 760, y: 0 }));
    expect(view.canvas!.nodes.filter((node) => node.selected)).toEqual([view.canvas!.nodes.at(-1)]);
    expect(view.canvas!.nodes.at(-1)?.data.promptDocument).toBeUndefined();
  });
});

describe('在提示词中直接 @ 资源', () => {
  const picked: PromptMention = {
    type: 'mention',
    mentionId: 'picked-image',
    label: image.name,
    assetId: image.id,
    assetVersion: 9,
    mediaType: 'image',
  };
  const prompt: PromptDocument = { version: 1, blocks: [picked] };

  it('项目资源补建固定版本来源，连线、引用和正文一起撤销重做，原首尾帧保持不变', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    const before = structuredClone(view.canvas!.nodes[2].data);
    const edges = structuredClone(view.canvas!.edges);
    act(() =>
      view.canvas!.onPromptDocumentChange!(prompt, 'video-target', {
        mention: picked,
        projectAsset: image,
      }),
    );
    const source = view.canvas!.nodes[3];
    expect(source.data).toMatchObject({
      mode: 'source',
      assetId: image.id,
      contentUrl: image.contentUrl,
    });
    expect(view.canvas!.edges).toEqual([
      ...edges,
      expect.objectContaining({
        source: source.id,
        target: 'video-target',
        targetHandle: 'input:referenceImage',
      }),
    ]);
    const after = view.canvas!.nodes[2].data;
    expect(after.videoMode).toBe('first_last_frame');
    expect(after.promptDocument).toEqual(prompt);
    expect(after.resourceRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: image.id, assetVersion: 1 }),
        expect.objectContaining({
          id: createConnectedResourceReferenceId(source.id, image.id),
          assetId: image.id,
          assetVersion: 9,
          attached: true,
        }),
      ]),
    );
    act(() => view.canvas!.onUndoCanvas!());
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.nodes[2].data).toEqual(before);
    expect(view.canvas!.edges).toEqual(edges);
    act(() => view.canvas!.onRedoCanvas!());
    expect(view.canvas!.nodes[3].id).toBe(source.id);
    expect(view.canvas!.nodes[2].data).toEqual(after);
    await waitFor(() => expect(canvas.edges).toHaveLength(3));
    expect(canvas.nodes[2].data.promptDocument).toEqual(prompt);
    expect(canvas.edges[2].sourceNodeId).toBe(source.id);
    expect(canvas.edges.slice(0, 2)).toEqual(
      edges.map((edge, index) => ({
        id: edge.id,
        sourceNodeId: edge.source,
        targetNodeId: edge.target,
        sourceHandle: edge.sourceHandle,
        targetHandle: edge.targetHandle,
        order: index,
      })),
    );
  });

  it('选择生成结果按画布的 v1 复用，目录 v9 不能改变来源，同次重选不重复建线', async () => {
    restoreLegacyCanvas();
    canvas.edges = [];
    canvas.nodes[2].data = initialCanvas().nodes[2].data;
    await openLegacyEditor();
    const mention = { ...picked, assetVersion: 1 };
    const change = view.canvas!.onPromptDocumentChange!;
    const selection = { mention, sourceNodeId: 'image-node-six' };
    act(() => {
      change({ version: 1, blocks: [mention] }, 'video-target', selection);
      const repeated = { ...mention, mentionId: 'repeat' };
      change({ version: 1, blocks: [mention, repeated] }, 'video-target', {
        ...selection,
        mention: repeated,
      });
    });
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.edges).toEqual([
      expect.objectContaining({ source: 'image-node-six', target: 'video-target' }),
    ]);
    const references = view.canvas!.nodes[2].data.resourceRefs!;
    expect(references.filter((item) => item.assetId === image.id)).toEqual([
      expect.objectContaining({ assetVersion: 1, attached: true }),
    ]);
    await waitFor(() => expect(canvas.edges).toHaveLength(1));
    expect(canvas.nodes[2].data.promptDocument?.blocks).toHaveLength(2);
  });

  it('正文 @ 添加新版本时保留同图同版本分别占用的首尾两帧', async () => {
    restoreLegacyCanvas();
    canvas.edges = [];
    const frames = (['firstFrame', 'lastFrame'] as const).map((role) => ({
      id: `reference:frame:${role}:${image.id}:1`,
      name: role === 'firstFrame' ? '首帧图' : '尾帧图',
      assetId: image.id,
      assetVersion: 1,
      mediaType: 'image' as const,
      attached: true,
      role,
    }));
    canvas.nodes[2].data.resourceRefs = frames;
    render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    await waitFor(() => expect(view.canvas?.nodes[0].data.resultAsset?.version).toBe(1));
    act(() =>
      view.canvas!.onPromptDocumentChange!(prompt, 'video-target', {
        mention: picked,
        projectAsset: image,
      }),
    );
    expect(view.canvas!.edges).toEqual([
      expect.objectContaining({ target: 'video-target', targetHandle: 'input:referenceImage' }),
    ]);
    const refs = view.canvas!.nodes[2].data.resourceRefs!;
    expect(refs.filter((ref) => ref.role === 'firstFrame' || ref.role === 'lastFrame')).toEqual(
      frames,
    );
    expect(refs.filter((ref) => ref.assetVersion === 9)).toEqual([
      expect.objectContaining({ assetId: image.id, assetVersion: 9, attached: true }),
    ]);
    const edgesAfter = structuredClone(view.canvas!.edges);
    const sameFrame = { ...picked, mentionId: 'picked-frame', assetVersion: 1 };
    const bothMentions = { ...prompt, blocks: [...prompt.blocks, sameFrame] };
    act(() =>
      view.canvas!.onPromptDocumentChange!(bothMentions, 'video-target', {
        mention: sameFrame,
        sourceNodeId: 'image-node-six',
      }),
    );
    expect(view.canvas!.edges).toEqual(edgesAfter);
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(refs);
    await waitFor(() => expect(canvas.nodes[2].data.promptDocument).toEqual(bothMentions));
    expect(canvas.nodes[2].data.resourceRefs).toEqual(refs);
  });

  it('来源已换版本时只保留所选正文，不误接新版或留下孤立节点', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    const edges = structuredClone(view.canvas!.edges);
    act(() =>
      view.canvas!.onPromptDocumentChange!(prompt, 'video-target', {
        mention: picked,
        sourceNodeId: 'image-node-six',
      }),
    );
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.edges).toEqual(edges);
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(prompt);
    expect(screen.getByText(/已保留引用，无法自动连线.*所选来源已变化/)).toBeInTheDocument();
  });
});

describe('上传资料独立保存', () => {
  it('同一编辑事件连续添加不同版本时读取实时资料池，不丢失批次前项', async () => {
    render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    const before = structuredClone(view.canvas!.nodes[2].data.promptDocument);
    const attach = view.canvas!.onResourceAttach!;
    act(() => {
      attach(image, 'video-target');
      attach({ ...image, latestVersion: 2 }, 'video-target');
      attach(image, 'video-target');
    });
    const references = view.canvas!.nodes[2].data.resourceRefs!;
    expect(
      references.slice(-2).map((reference) => [reference.assetId, reference.assetVersion]),
    ).toEqual([
      [image.id, 9],
      [image.id, 2],
    ]);
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(before);
    await waitFor(() => expect(canvas.nodes[2].data.resourceRefs).toEqual(references));
  });

  it('上传完成只追加资料，保存刷新与撤销重做保留正文和冻结版本', async () => {
    const app = render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    const before = structuredClone(view.canvas!.nodes[2].data);
    const edges = structuredClone(view.canvas!.edges);
    act(() => view.canvas!.onResourceAttach!(image, 'video-target'));
    const attached = view.canvas!.nodes[2].data;
    expect(attached.promptDocument).toEqual(before.promptDocument);
    expect(attached.prompt).toEqual(before.prompt);
    expect(view.canvas!.edges).toEqual(edges);
    expect(attached.resourceRefs?.at(-1)).toMatchObject({
      assetId: image.id,
      assetVersion: 9,
      name: '图片生成节点 6',
      attached: true,
    });
    expect(
      attached.resourceRefs?.filter((reference) => reference.assetId === image.id),
    ).toHaveLength(1);
    const references = structuredClone(attached.resourceRefs);
    act(() => view.canvas!.onResourceAttach!(image, 'video-target'));
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(references);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes[2].data).toEqual(before);
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(references);
    await waitFor(() => expect(canvas.nodes[2].data.resourceRefs).toEqual(references));
    expect(canvas.nodes[2].data.promptDocument).toEqual(before.promptDocument);
    app.unmount();
    view.canvas = null;
    render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual(references);
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(before.promptDocument);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
  });

  it('新资料保留当前视频模式和提示词', async () => {
    canvas.nodes[2].data.promptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '原始正文' }],
    };
    canvas.nodes[2].data.resourceRefs = [];
    canvas.nodes[2].data.videoMode = 'text_to_video';
    canvas.edges = [];
    render(<App />);
    await screen.findByRole('textbox', { name: '提示词' });
    act(() => view.canvas!.onResourceAttach!(image, 'video-target'));
    expect(view.canvas!.nodes[2].data.videoMode).toBe('text_to_video');
    expect(view.canvas!.nodes[2].data.promptDocument).toEqual(canvas.nodes[2].data.promptDocument);
  });

  // 独立场景使用 beforeEach 的全新项目状态，避免前一场景草稿触发真实冲突保护。
  it('重复帧资料保持原模式和连线且附加幂等', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    const before = structuredClone(view.canvas!.nodes);
    const edges = structuredClone(view.canvas!.edges);
    act(() => view.canvas!.onResourceAttach!({ ...image, latestVersion: 1 }, 'video-target'));
    expect(view.canvas!.nodes).toEqual(before);
    expect(view.canvas!.edges).toEqual(edges);
    expect(() => act(() => view.canvas!.onResourceAttach!(image, 'video-target'))).not.toThrow();
    expect(view.canvas!.edges).toEqual(edges);
    const after = view.canvas!.nodes[2].data;
    expect(view.canvas!.nodes).toEqual([
      ...before.slice(0, 2),
      { ...before[2], data: { ...before[2].data, resourceRefs: after.resourceRefs, stale: true } },
    ]);
    expect(after.videoMode).toBe(before[2].data.videoMode);
    expect(after.promptDocument).toEqual(before[2].data.promptDocument);
    expect(after.resourceRefs?.filter((ref) => ref.assetId === image.id)).toEqual([
      expect.objectContaining({ assetVersion: 1 }),
      expect.objectContaining({ assetVersion: 9, attached: true }),
    ]);
    expect(after.resourceRefs?.find((ref) => ref.assetVersion === 9)?.role).toBeUndefined();
    act(() => view.canvas!.onResourceAttach!(image, 'video-target'));
    expect(view.canvas!.nodes[2].data).toEqual(after);
    await waitFor(() => expect(canvas.nodes[2].data.resourceRefs).toEqual(after.resourceRefs));
  });
});

/** 选中和编辑器焦点分离，不改变已有资源执行合同。 */
describe('选区创建兼容现有编辑与运行入口', () => {
  it('点击多选成员只切换编辑器，减选后同步剩余节点，点击外部节点才切为单选', async () => {
    restoreLegacyCanvas();
    await openLegacyEditor();
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'select', id: 'image-node-six', selected: true },
        { type: 'select', id: 'image-node-mansui', selected: true },
      ]),
    );
    const selected = view.canvas!.nodes.filter((node) => node.selected).map((node) => node.id);
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[0]));
    expect(view.canvas!.selectedNode?.id).toBe('image-node-six');
    expect(view.canvas!.nodes.filter((node) => node.selected).map((node) => node.id)).toEqual(
      selected,
    );
    act(() =>
      view.canvas!.onNodesChange([{ type: 'select', id: 'image-node-six', selected: false }]),
    );
    expect(view.canvas!.selectedNode?.id).toBe('image-node-mansui');
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[2]));
    expect(view.canvas!.nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      'video-target',
    ]);
  });

  it('显式运行才提交完整提及，沿用服务端拒绝处理且不降级为纯文字重发', async () => {
    restoreLegacyCanvas();
    allowRejectedSubmission = true;
    await openLegacyEditor();
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'select', id: 'image-node-six', selected: true },
        { type: 'select', id: 'image-node-mansui', selected: true },
      ]),
    );
    act(() => view.canvas!.onAddSelectionGenerateNode?.('text', { x: 760, y: 0 }));
    const node = view.canvas!.nodes.at(-1)!;
    const getPosts = () =>
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          String(input).endsWith('/' + node.id + '/runs') && init?.method === 'POST',
      );
    expect(getPosts()).toHaveLength(0);
    act(() => view.canvas!.onRunNode(node, 'sameNode'));
    await screen.findByText('合成拒绝，不创建任务');
    expect(getPosts()).toHaveLength(1);
    const body = JSON.parse(String(getPosts()[0][1]?.body));
    expect(body.promptDocument).toEqual(node.data.promptDocument);
    expect(body.parameters.prompt).toBe(renderPromptDocument(node.data.promptDocument!));
    expect(view.canvas!.nodes.at(-1)?.data.promptDocument).toEqual(node.data.promptDocument);
  });
});
