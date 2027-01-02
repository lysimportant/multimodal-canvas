import { gunzipSync } from 'node:zlib';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from '@multimodal-canvas/ui';
import { StrictMode, type ComponentProps, type DragEvent } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderPromptDocument, resolveImageOutputParameters } from '@multimodal-canvas/domain';
import type {
  Asset,
  CanvasDocument,
  PromptDocument,
  RequestPromptRecord,
  RunRecord,
  RunSnapshot,
} from '@multimodal-canvas/domain';
import type { WorkflowCanvasProps } from './workspace/WorkflowCanvas';
import type { ResourcePanel } from './workspace/ResourcePanel';

/** 只替换重型画布视图，保留 App 的真实状态、请求与 Ant Design 交互。 */
const playCompletionSound = vi.hoisted(() => vi.fn());
vi.mock('./workspace/useNodeCompletionSound', () => ({
  useNodeCompletionSound: () => playCompletionSound,
}));

const view = vi.hoisted(() => ({
  canvas: null as WorkflowCanvasProps | null,
  resource: null as ComponentProps<typeof ResourcePanel> | null,
}));
vi.mock('./workspace/WorkflowCanvas', () => ({
  WorkflowCanvas: (props: WorkflowCanvasProps) => {
    view.canvas = props;
    return (
      <section aria-label="测试画布">
        <Button type="button" onClick={props.onClearCanvas}>
          测试清空画布
        </Button>
        <Button type="button" onClick={props.onClearEmptyNodes}>
          测试清空空节点
        </Button>
        <Button type="button" onClick={props.onUndoCanvas}>
          测试撤销
        </Button>
        <output aria-label="画布节点">{props.nodes.map((node) => node.id).join(',')}</output>
      </section>
    );
  },
}));
vi.mock('./workspace/ResourcePanel', () => ({
  ResourcePanel: (props: ComponentProps<typeof ResourcePanel>) => {
    view.resource = props;
    return (
      <section aria-label="测试资源库">
        <Button type="button" onClick={props.onToggleCollapsed}>
          切换测试资源栏
        </Button>
        {props.onOpenAssetLibrary ? (
          <Button type="button" onClick={props.onOpenAssetLibrary}>
            素材库
          </Button>
        ) : null}
        {props.assets.map((asset) => (
          <Button type="button" key={asset.id} onClick={() => props.onRenameAsset(asset)}>
            重命名 {asset.name}
          </Button>
        ))}
      </section>
    );
  },
}));

import { App } from './App';
import * as auth from './auth-client';
import * as commandPalette from './CommandPalette';
import * as exports from './export-utils';
import { readOperationLogs } from './operation-log';
import { navigateApp } from './routing/router';
import { PUBLIC_API_CATALOG_URL } from './workspace/contracts';
import { createConnectedResourceReferenceId } from './workspace/connected-prompt-assets';
import {
  RESOURCE_PANEL_DRAWER_VERSION_KEY,
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from './state/workspace-preferences';

/** 测试只使用合成项目、账户和资源，不访问真实服务。 */
const project = {
  id: 'modal-project',
  name: '弹窗测试项目',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const secondProject = { ...project, id: 'second-project', name: '第二个项目' };
const asset: Asset = {
  id: 'modal-asset',
  name: '原资源名称',
  mediaType: 'image',
  mimeType: 'image/png',
  contentUrl: '/v1/assets/modal-asset/content',
  sizeBytes: 1024,
  status: 'ready',
  tags: [],
};
const session = {
  user: {
    id: 'modal-user',
    role: 'admin' as const,
    email: 'modal@example.test',
    createdAt: project.createdAt,
  },
};

/** 构造无提示词、无资源的生成节点；额外字段按测试显式加入。 */
function emptyNode(id: string): CanvasDocument['nodes'][number] {
  return {
    id,
    type: 'text',
    position: { x: 100, y: 100 },
    data: { label: id, mode: 'generate', mediaType: 'text', parameters: {} },
  };
}

/** 构造图片生成节点，测试重试时只替换当前节点配置而不替换节点身份。 */
function imageNode(
  id: string,
  modelAlias: string,
  credentialId?: string,
): CanvasDocument['nodes'][number] {
  return {
    id,
    type: 'image',
    position: { x: 100, y: 100 },
    data: {
      label: '图片生成节点',
      mode: 'generate',
      mediaType: 'image',
      modelAlias,
      ...(credentialId ? { credentialId } : {}),
      parameters: { prompt: '重新生成图片' },
    },
  };
}

/** 构造视频生成节点，用于验证原任务的只读资源恢复。 */
function videoNode(id: string, modelAlias: string): CanvasDocument['nodes'][number] {
  return {
    id,
    type: 'video',
    position: { x: 100, y: 100 },
    data: {
      label: '视频生成节点',
      mode: 'generate',
      mediaType: 'video',
      modelAlias,
      prompt: '生成视频',
      parameters: { prompt: '生成视频' },
    },
  };
}

/** 构造图片节点重试使用的完整冻结快照，避免测试夹具绕过运行合同。 */
function imageRunSnapshot(canvasRevision: number, modelAlias: string): RunSnapshot {
  return {
    projectId: project.id,
    canvasRevision,
    targetNodeId: 'image-node',
    modelAlias,
    parameters: {},
    submittedAt: '2026-09-25T00:00:00.000Z',
    nodes: [imageNode('image-node', modelAlias)],
    edges: [],
    inputs: [],
  };
}

/** 为运行恢复和重试轮询提供最小的前端运行记录。 */
function runRecord(overrides: Partial<RunRecord>): RunRecord {
  return {
    id: 'run-image-failed',
    projectId: project.id,
    targetNodeId: 'image-node',
    status: 'failed',
    progress: 100,
    attempt: 1,
    provider: 'newapi',
    modelAlias: 'image-old',
    snapshot: imageRunSnapshot(1, 'image-old'),
    createdAt: '2026-09-25T00:00:00.000Z',
    updatedAt: '2026-09-25T00:01:00.000Z',
    error: '上游请求失败',
    ...overrides,
  };
}
type PublicRunRecord = RunRecord & { platformJobId?: string; errorCode?: string };

/** 保持视频 Run 的目标节点与冻结快照一致，并允许模拟公开的上游任务 ID。 */
function videoRunRecord(overrides: Partial<PublicRunRecord> = {}): PublicRunRecord {
  const { platformJobId, ...runOverrides } = overrides;
  return {
    ...runRecord({
      id: 'run-video-failed',
      targetNodeId: 'video-node',
      modelAlias: 'video-old',
      snapshot: {
        ...imageRunSnapshot(1, 'video-old'),
        targetNodeId: 'video-node',
        nodes: [videoNode('video-node', 'video-old')],
      },
      ...runOverrides,
    }),
    ...(platformJobId ? { platformJobId } : {}),
  };
}
/** 返回 JSON 响应并保留 HTTP 状态，供 App 的真实错误处理消费。 */
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 人工释放请求，精确覆盖提交、轮询和画布保存的并发窗口。 */
function pendingResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Response>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 拦截每个节点的一次创建与独立轮询；调用方决定何时到达终态。 */
function pendingNodeRuns(nodeIds: string[], delayCreation = false) {
  const api = fetchMock.getMockImplementation()!;
  const posts: string[] = [];
  const creates = new Map(nodeIds.map((id) => [id, pendingResponse()]));
  const polls = new Map(nodeIds.map((id) => [id, pendingResponse()]));
  const runs = new Map(
    nodeIds.map((id) => [
      id,
      runRecord({
        id: 'run-' + id,
        targetNodeId: id,
        status: 'running',
        progress: 10,
        error: undefined,
      }),
    ]),
  );
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost:3000').pathname;
    for (const [id, run] of runs) {
      if (path === '/v1/nodes/' + id + '/runs' && init?.method === 'POST') {
        posts.push(id);
        return delayCreation ? creates.get(id)!.promise : Promise.resolve(json({ run }, 202));
      }
      if (path === '/v1/runs/' + run.id && (!init?.method || init.method === 'GET')) {
        return polls.get(id)!.promise;
      }
    }
    return api(input, init);
  });
  return { posts, creates, polls, runs };
}
let canvas: CanvasDocument;
/** 每个用例独立设置资源列表，拖拽回归使用 50 个合成资源。 */
let resourceAssets: Asset[];
let fetchMock: ReturnType<typeof vi.fn>;
let renameFailure: string | null;
let createFailure: string | null;
let saveFailure: string | null;
let projectRuns: RunRecord[];
let runPromptRecords: Array<RequestPromptRecord & { id: string }>;
let currentRun: RunRecord | null;
/** 能力开放合同测试使用的动态运行响应，按节点身份回显已提交参数。 */
let dynamicRuns: Map<string, RunRecord>;
let dynamicRunSequence: number;

/** 按真实 URL 和方法提供最小后端合同；未声明请求直接使测试失败。 */
function installApi() {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      'http://localhost:3000',
    );
    const method = init?.method ?? 'GET';
    const name = url.pathname;
    if (name === '/v1/models') return json({ models: [] });
    if (name === '/v1/settings/ai') return json({ settings: { defaultModels: {} } });
    if (name.endsWith('/models/defaults')) return json({ defaults: {} });
    if (name === '/v1/prompt-skills') return json({ skills: [] });
    if (name === '/v1/assets' && method === 'GET') return json({ assets: resourceAssets });
    if (name === '/v1/assets/batch-delete' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { assetIds?: string[] };
      const requested = body.assetIds ?? [];
      const existingIds = new Set(resourceAssets.map((entry) => entry.id));
      const deletedAssetIds = requested.filter((id) => existingIds.has(id));
      const missingAssetIds = requested.filter((id) => !existingIds.has(id));
      resourceAssets = resourceAssets.filter((entry) => !deletedAssetIds.includes(entry.id));
      return json({ deletedAssetIds, missingAssetIds });
    }
    if (name === '/v1/assets/' + asset.id && method === 'PATCH') {
      if (renameFailure) return json({ error: renameFailure }, 500);
      const updated = {
        ...resourceAssets.find((entry) => entry.id === asset.id)!,
        ...JSON.parse(String(init?.body)),
      };
      resourceAssets = resourceAssets.map((entry) => (entry.id === asset.id ? updated : entry));
      return json({ asset: updated });
    }
    if (name === '/v1/projects' && method === 'GET')
      return json({ projects: [project, secondProject] });
    if (name === '/v1/projects' && method === 'POST') {
      if (createFailure) return json({ error: createFailure }, 500);
      return json({ project: { ...secondProject, ...JSON.parse(String(init?.body)) } });
    }
    if (name === '/v1/projects/' + project.id) return json({ project });
    if (name === '/v1/projects/' + secondProject.id) return json({ project: secondProject });
    if (name.endsWith('/canvas') && method === 'GET') return json({ canvas });
    if (name.endsWith('/canvas') && method === 'PATCH') {
      if (saveFailure) return json({ error: saveFailure }, 500);
      canvas = { ...JSON.parse(String(init?.body)), revision: canvas.revision + 1 };
      return json({ canvas });
    }
    if (name.endsWith('/runs') && method === 'GET') return json({ runs: projectRuns });
    const promptList = /^\/v1\/runs\/([^/]+)\/request-prompts$/.exec(name);
    if (promptList)
      return json({
        records: runPromptRecords.filter(
          (record) => record.runId === decodeURIComponent(promptList[1]!),
        ),
      });
    const promptDetail = /^\/v1\/runs\/([^/]+)\/request-prompts\/([^/]+)$/.exec(name);
    if (promptDetail)
      return json({
        record: runPromptRecords.find(
          (record) =>
            record.runId === decodeURIComponent(promptDetail[1]!) &&
            record.id === decodeURIComponent(promptDetail[2]!),
        ),
      });
    if (name === '/v1/nodes/image-node/runs' && method === 'POST') {
      if (currentRun) return json({ run: currentRun }, 202);
    }
    const nodeRunMatch = /^\/v1\/nodes\/([^/]+)\/runs$/.exec(name);
    if (nodeRunMatch && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const targetNodeId = decodeURIComponent(nodeRunMatch[1]!);
      const modelAlias = typeof body.modelAlias === 'string' ? body.modelAlias : 'dynamic-model';
      const parameters =
        body.parameters && typeof body.parameters === 'object'
          ? (body.parameters as Record<string, unknown>)
          : {};
      const run = runRecord({
        id: `dynamic-run-${++dynamicRunSequence}`,
        projectId: project.id,
        targetNodeId,
        status: 'succeeded',
        progress: 100,
        modelAlias,
        error: undefined,
        snapshot: {
          projectId: project.id,
          canvasRevision: canvas.revision,
          targetNodeId,
          modelAlias,
          parameters,
          submittedAt: project.createdAt,
          nodes: structuredClone(canvas.nodes),
          edges: structuredClone(canvas.edges),
          inputs: [],
        },
      });
      dynamicRuns.set(run.id, run);
      return json({ run }, 202);
    }
    if (name === '/v1/runs/' + currentRun?.id && method === 'GET') {
      if (currentRun) return json({ run: currentRun });
    }
    const dynamicRunMatch = /^\/v1\/runs\/([^/]+)$/.exec(name);
    if (dynamicRunMatch && method === 'GET') {
      const run = dynamicRuns.get(dynamicRunMatch[1]!);
      if (run) return json({ run });
    }
    if (name.includes('/export/'))
      return new Response('export-fixture', {
        headers: { 'content-disposition': 'attachment; filename="workflow.json"' },
      });
    throw new Error('未声明的测试请求：' + method + ' ' + name);
  });
  vi.stubGlobal('fetch', fetchMock);
}

/** 等待画布和运行状态回填完毕，不使用空测试或固定时间替代加载断言。 */
async function renderCanvas(expectedEmptyNodes = 2) {
  const result = render(<App />);
  await screen.findByRole('region', { name: '测试画布' });
  await waitFor(() => expect(screen.getByRole('button', { name: '打开项目集合' })).toBeEnabled());
  await waitFor(() => expect(view.canvas?.clearCounts?.emptyNodes).toBe(expectedEmptyNodes));
  return result;
}

/** 从账户悬浮菜单读取画布动作，菜单标签与当前选中节点状态保持一致。 */
async function accountMenuAction(label: string) {
  await userEvent.hover(screen.getByRole('button', { name: '账户菜单' }));
  const menu = await screen.findByRole('menu', { name: '账户操作' });
  return within(menu).getByRole('menuitem', { name: label });
}

/** 从画布统一停止入口打开确认窗口，不在确认前执行取消副作用。 */
async function openStopConfirmation(nodeId: string) {
  act(() => view.canvas!.onStopNode?.(nodeId));
  return screen.findByRole('dialog', { name: '取消当前生成？' });
}

/** 确认停止一个节点；异步取消结果仍由具体测试等待和断言。 */
async function confirmStop(nodeId: string) {
  const dialog = await openStopConfirmation(nodeId);
  await userEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
}

/** 获取实际的资源 PATCH 调用，取消和空值必须不产生写请求。 */
function renameRequests() {
  return fetchMock.mock.calls.filter(
    ([url, init]) => String(url).endsWith('/v1/assets/' + asset.id) && init?.method === 'PATCH',
  );
}

/** 模拟异步回填；通过实际画布更新接口提交，确保 App refs 和历史一起更新。 */
function fillNode(id: string, prompt: string) {
  const node = view.canvas!.nodes.find((node) => node.id === id)!;
  act(() =>
    view.canvas!.onNodesChange([
      { type: 'replace', id, item: { ...node, data: { ...node.data, prompt } } },
    ]),
  );
}

/** 找到重新确认的活动窗口，避免把关闭动画中的上一轮窗口当成当前范围。 */
async function changedConfirmation(kind: '画布' | '节点') {
  const content = await screen.findByText(new RegExp(kind + '状态已变化，请确认更新后的范围'));
  return content.closest('[role="dialog"]') as HTMLElement;
}

beforeAll(async () => {
  // 在用例开始前预加载真实工作区模块，避免首次编译计入单个用例的超时。
  await Promise.all([import('./AppRouteShell'), import('./CanvasApplication')]);
});

beforeEach(() => {
  playCompletionSound.mockClear();
  window.history.replaceState(null, '', '/projects/' + project.id);
  window.localStorage.clear();
  auth.clearAuthSession();
  auth.persistAuthSession(session);
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  vi.spyOn(auth, 'fetchCurrentSession').mockResolvedValue(session);
  vi.spyOn(auth, 'openAuthEventStream').mockResolvedValue(undefined);
  vi.spyOn(exports, 'downloadProjectExport').mockImplementation(() => {});
  canvas = { revision: 1, nodes: [emptyNode('empty-one'), emptyNode('empty-two')], edges: [] };
  resourceAssets = [asset];
  view.canvas = null;
  view.resource = null;
  renameFailure = null;
  createFailure = null;
  saveFailure = null;
  projectRuns = [];
  runPromptRecords = [];
  currentRun = null;
  dynamicRuns = new Map();
  dynamicRunSequence = 0;
  installApi();
});
afterEach(() => {
  cleanup();
  auth.clearAuthSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
});

describe('嵌入账号核验', () => {
  const origin = new URL(PUBLIC_API_CATALOG_URL).origin;

  function embedAt(path: string) {
    const host = { postMessage: vi.fn() };
    vi.spyOn(window, 'parent', 'get').mockReturnValue(host as unknown as Window);
    window.history.replaceState(null, '', path);
    return host;
  }

  function sendHostMessage(host: object, data: unknown, from = origin) {
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', { data, origin: from, source: host as Window }),
      );
    });
  }

  function respondWithAccount({
    externalUserId = '42',
    issuer = origin,
    status = 'active',
    failureStatus,
  }: { externalUserId?: string; issuer?: string; status?: string; failureStatus?: number } = {}) {
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const pathname = new URL(String(input), window.location.origin).pathname;
      if (pathname === '/v1/account/newapi' || pathname === '/v1/account/newapi/sync') {
        if (failureStatus) return json({ error: 'synthetic failure' }, failureStatus);
        return json({ account: { issuer, externalUserId, status, groups: [], links: {} } });
      }
      return fallback(input, init);
    });
  }

  function projectRequests() {
    return fetchMock.mock.calls.filter(
      ([input]) => new URL(String(input), window.location.origin).pathname === '/v1/projects',
    );
  }

  it('只接受预期父窗口的合法身份，在服务端核验前不挂载工作台，切号时立即撤下', async () => {
    const host = embedAt('/studio?view=image&embed=1');
    respondWithAccount();
    render(<App />);

    expect(host.postMessage.mock.calls).toEqual([[{ type: 'canvas:identify' }, origin]]);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/v1/account/newapi'),
        expect.anything(),
      ),
    );
    sendHostMessage(
      host,
      { type: 'newapi:identity', userId: '42' },
      'https://external.example.test',
    );
    sendHostMessage(window, { type: 'newapi:identity', userId: '42' });
    for (const userId of [42, '0', '042', '42\n', '1e2']) {
      sendHostMessage(host, { type: 'newapi:identity', userId });
    }
    expect(screen.queryByRole('heading', { name: '制图工作台' })).not.toBeInTheDocument();
    expect(projectRequests()).toHaveLength(0);
    expect(host.postMessage).toHaveBeenCalledTimes(1);

    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    expect(await screen.findByRole('heading', { name: '制图工作台' })).toBeVisible();
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:ready' }, origin);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    expect(host.postMessage).toHaveBeenCalledTimes(2);

    sendHostMessage(host, { type: 'newapi:identity', userId: '43' });
    expect(screen.queryByRole('heading', { name: '制图工作台' })).not.toBeInTheDocument();
    expect(host.postMessage.mock.calls).toEqual([
      [{ type: 'canvas:identify' }, origin],
      [{ type: 'canvas:ready' }, origin],
      [{ type: 'canvas:login-required' }, origin],
    ]);
  });

  it.each([
    ['anonymous', 'login-required'],
    ['mismatch', 'login-required'],
    ['wrong-issuer', 'login-required'],
    ['disabled', 'login-required'],
    ['account-revoked', 'login-required'],
    ['account-error', 'error'],
    ['session-error', 'error'],
  ])('%s 时禁止默认项目读取与创建', async (scenario, signal) => {
    const host = embedAt('/?embed=1');
    respondWithAccount({
      externalUserId: scenario === 'mismatch' ? '41' : '42',
      issuer: scenario === 'wrong-issuer' ? 'https://external.example.test' : origin,
      status: scenario === 'disabled' ? 'disabled' : 'active',
      failureStatus:
        scenario === 'account-error' ? 503 : scenario === 'account-revoked' ? 401 : undefined,
    });
    if (scenario === 'anonymous') {
      auth.clearAuthSession();
      vi.mocked(auth.fetchCurrentSession).mockResolvedValue(null);
    }
    if (scenario === 'session-error') {
      vi.mocked(auth.fetchCurrentSession).mockRejectedValue(new Error('synthetic failure'));
    }
    render(<App />);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });

    await waitFor(() =>
      expect(host.postMessage).toHaveBeenLastCalledWith({ type: `canvas:${signal}` }, origin),
    );
    expect(projectRequests()).toHaveLength(0);
    expect(screen.queryByRole('region', { name: '测试画布' })).not.toBeInTheDocument();
  });

  it('账号匹配后才允许根入口读取项目并继续现有画布', async () => {
    const host = embedAt('/?embed=1');
    respondWithAccount();
    render(<App />);

    expect(projectRequests()).toHaveLength(0);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const canvasRegion = await screen.findByRole('region', { name: '测试画布' });
    expect(canvasRegion).toBeVisible();
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:ready' }, origin);
    expect(window.location.pathname).toBe(`/projects/${project.id}`);
    const methods = projectRequests().map(([, init]) => init?.method ?? 'GET');
    expect(methods).toContain('GET');
    expect(methods).not.toContain('POST');
    expect(fireEvent.keyDown(canvasRegion, { key: 'Enter', ctrlKey: true })).toBe(false);
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:expand' }, origin);
  });

  it('嵌入充值等待画布保存，连点只通知一次，宿主停留时可以再试', async () => {
    const host = embedAt('/?embed=1');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    respondWithAccount();
    const fallback = fetchMock.getMockImplementation()!;
    const releaseSave = pendingResponse();
    const save = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await releaseSave.promise;
      return fallback(input, init);
    });
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/canvas') && init?.method === 'PATCH'
        ? save(input, init)
        : fallback(input, init),
    );
    render(<App />);
    expect(screen.queryByRole('button', { name: '积分充值' })).not.toBeInTheDocument();
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const topUp = await screen.findByRole('button', { name: '积分充值' });
    await waitFor(() => expect(topUp).toBeEnabled());
    host.postMessage.mockClear();

    fillNode('empty-one', '充值前保存的编辑');
    fireEvent.click(topUp, { detail: 1 });
    fireEvent.click(topUp, { detail: 2 });
    expect(topUp).toBeDisabled();
    expect(save).toHaveBeenCalledTimes(1);
    expect(host.postMessage).not.toHaveBeenCalled();

    await act(async () => releaseSave.resolve(json({})));
    expect(canvas.nodes[0].data.prompt).toBe('充值前保存的编辑');
    expect(topUp).toBeEnabled();
    fireEvent.click(topUp, { detail: 2 });
    expect(host.postMessage.mock.calls).toEqual([[{ type: 'canvas:open-wallet' }, origin]]);
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(topUp, { detail: 1 });
    await waitFor(() => expect(host.postMessage).toHaveBeenCalledTimes(2));
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:open-wallet' }, origin);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('嵌入充值保存失败时显示错误、保留草稿，重试成功后才通知宿主', async () => {
    const host = embedAt('/?embed=1');
    respondWithAccount();
    render(<App />);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const topUp = await screen.findByRole('button', { name: '积分充值' });
    await waitFor(() => expect(topUp).toBeEnabled());
    host.postMessage.mockClear();

    saveFailure = '充值前画布保存失败';
    fillNode('empty-one', '应保留的充值前草稿');
    fireEvent.click(topUp);
    expect(await screen.findByText('充值前画布保存失败')).toBeVisible();
    expect(view.canvas!.nodes[0].data.prompt).toBe('应保留的充值前草稿');
    expect(host.postMessage).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(`/projects/${project.id}`);

    saveFailure = null;
    fireEvent.click(topUp);
    await waitFor(() =>
      expect(host.postMessage.mock.calls).toEqual([[{ type: 'canvas:open-wallet' }, origin]]),
    );
    expect(canvas.nodes[0].data.prompt).toBe('应保留的充值前草稿');
  });

  it('嵌入充值沿用节点内容写入锁', async () => {
    const host = embedAt('/?embed=1');
    respondWithAccount();
    const api = fetchMock.getMockImplementation()!;
    const upload = pendingResponse();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/v1/assets/uploads/init') ? upload.promise : api(input, init),
    );
    render(<App />);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const topUp = await screen.findByRole('button', { name: '积分充值' });
    await waitFor(() => expect(topUp).toBeEnabled());
    host.postMessage.mockClear();

    const file = new File(['text'], 'source.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    let result!: Promise<string | void>;
    act(() => {
      result = view
        .canvas!.nodeContentHandlers!.upload('empty-one', file, vi.fn())
        .catch((error: Error) => error.message);
    });
    fireEvent.click(topUp);
    expect(await screen.findByText('节点内容正在保存，请完成后再离开画布')).toBeVisible();
    expect(host.postMessage).not.toHaveBeenCalled();
    await act(async () => upload.resolve(json({ error: '合成上传失败' }, 500)));
    expect(await result).toBe('合成上传失败');

    fireEvent.click(topUp);
    await waitFor(() =>
      expect(host.postMessage.mock.calls).toEqual([[{ type: 'canvas:open-wallet' }, origin]]),
    );
  });

  it('独立画布充值仍在新标签打开账号服务的钱包', async () => {
    const issuer = 'https://wallet.example.test';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    respondWithAccount({ issuer });
    await renderCanvas();
    fireEvent.click(await screen.findByRole('button', { name: '积分充值' }));
    expect(open).toHaveBeenCalledExactlyOnceWith(
      `${issuer}/console/topup`,
      '_blank',
      'noopener,noreferrer',
    );
  });

  it.each([
    ['/studio?view=image', '制图工作台'],
    ['/studio?view=unknown&embed=1', 'LoveTV'],
  ])('普通框架入口保持原行为 %s', async (path, heading) => {
    const host = embedAt(path);
    render(<App />);

    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(host.postMessage).not.toHaveBeenCalled();
  });

  it('嵌入快捷键在账号就绪后用 Ctrl+Enter 放大并阻止视频生成', async () => {
    const host = embedAt('/studio?view=video&embed=1');
    respondWithAccount();
    render(<App />);

    const expand = { key: 'Enter', ctrlKey: true };
    expect(fireEvent.keyDown(window, expand)).toBe(true);
    expect(host.postMessage).toHaveBeenCalledTimes(1);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const prompt = await screen.findByRole('textbox', { name: '运镜与动作描述' });
    const generateError = /请先选择一个可用的视频模型/;
    expect(prompt).toHaveAttribute('placeholder', expect.stringContaining('Ctrl + Enter 放大'));

    expect(fireEvent.keyDown(prompt, { ...expand, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(prompt, { ...expand, keyCode: 229 })).toBe(true);
    expect(host.postMessage).toHaveBeenCalledTimes(2);

    expect(fireEvent.keyDown(window, { ...expand, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { ...expand, altKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { ...expand, metaKey: true })).toBe(true);
    expect(host.postMessage).toHaveBeenCalledTimes(2);

    expect(fireEvent.keyDown(prompt, expand)).toBe(false);
    expect(fireEvent.keyDown(prompt, { ...expand, repeat: true })).toBe(false);
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:expand' }, origin);
    expect(host.postMessage).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(generateError)).not.toBeInTheDocument();
    fireEvent.keyDown(prompt, { key: 'Enter', metaKey: true });
    expect(await screen.findByText(generateError)).toBeVisible();
  });

  it('快速按 Esc 可在放大确认前请求还原，并按受信状态决定是否保留本地操作', async () => {
    const host = embedAt('/studio?view=video&embed=1');
    respondWithAccount();
    render(<App />);

    const escape = { key: 'Escape' };
    expect(fireEvent.keyDown(window, escape)).toBe(true);
    expect(host.postMessage.mock.calls).toEqual([[{ type: 'canvas:identify' }, origin]]);
    sendHostMessage(host, { type: 'newapi:identity', userId: '42' });
    const prompt = await screen.findByRole('textbox', { name: '运镜与动作描述' });
    const localKeyDown = vi.fn();
    prompt.addEventListener('keydown', localKeyDown);
    host.postMessage.mockClear();

    fireEvent.keyDown(prompt, { key: 'Enter', ctrlKey: true });
    expect(fireEvent.keyDown(prompt, escape)).toBe(true);
    expect(localKeyDown).toHaveBeenCalledTimes(1);
    expect(host.postMessage.mock.calls).toEqual([
      [{ type: 'canvas:expand' }, origin],
      [{ type: 'canvas:restore' }, origin],
    ]);

    sendHostMessage(host, { type: 'newapi:expanded' }, 'https://external.example.test');
    sendHostMessage(window, { type: 'newapi:expanded' });
    sendHostMessage(host, { type: 'newapi:expanded', extra: true });
    expect(fireEvent.keyDown(prompt, escape)).toBe(true);
    expect(localKeyDown).toHaveBeenCalledTimes(2);
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:restore' }, origin);

    sendHostMessage(host, { type: 'newapi:expanded' });
    expect(fireEvent.keyDown(prompt, { ...escape, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(prompt, { ...escape, ctrlKey: true })).toBe(true);
    expect(host.postMessage).toHaveBeenCalledTimes(3);
    localKeyDown.mockClear();
    sendHostMessage(host, { type: 'newapi:restored', extra: true });
    expect(fireEvent.keyDown(prompt, escape)).toBe(false);
    expect(fireEvent.keyDown(prompt, { ...escape, repeat: true })).toBe(false);
    expect(localKeyDown).not.toHaveBeenCalled();
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:restore' }, origin);
    expect(host.postMessage).toHaveBeenCalledTimes(4);

    sendHostMessage(host, { type: 'newapi:restored' });
    expect(fireEvent.keyDown(prompt, escape)).toBe(true);
    expect(fireEvent.keyDown(prompt, { ...escape, repeat: true })).toBe(true);
    expect(localKeyDown).toHaveBeenCalledTimes(2);
    expect(host.postMessage).toHaveBeenLastCalledWith({ type: 'canvas:restore' }, origin);
    expect(host.postMessage).toHaveBeenCalledTimes(5);
  });
});

describe('工作台直达入口', () => {
  it('独立站的视频工作台保留 Ctrl+Enter 生成提示和快捷键', async () => {
    window.history.replaceState(null, '', '/studio?view=video&embed=1');
    render(<App />);

    const prompt = await screen.findByRole('textbox', { name: '运镜与动作描述' });
    expect(prompt).toHaveAttribute('placeholder', expect.stringContaining('Cmd/Ctrl + Enter 生成'));
    expect(fireEvent.keyDown(prompt, { key: 'Escape' })).toBe(true);
    fireEvent.keyDown(prompt, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByText(/请先选择一个可用的视频模型/)).toBeVisible();
  });

  it('打开嵌入式制图工作台，并响应同路径视频、返回和未知视图', async () => {
    window.history.replaceState(null, '', '/studio?view=image&embed=1');
    render(<App />);

    expect(await screen.findByRole('heading', { name: '制图工作台' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '制图工作台' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('button', { name: '直接生成图片' })).toBeVisible();
    expect(screen.queryByRole('complementary', { name: '侧边导航' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '打开主菜单' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '设置' })).toBeVisible();

    act(() => {
      navigateApp('/studio?view=video', { transition: false });
    });
    expect(screen.getByRole('region', { name: '短漫剧创作参数' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '短漫剧工作台' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('navigation', { name: '工作台导航' })).toBeVisible();

    window.history.back();
    expect(await screen.findByRole('heading', { name: '制图工作台' })).toBeVisible();

    act(() => {
      navigateApp('/studio?view=unknown', { transition: false });
    });
    expect(screen.getByRole('heading', { name: 'LoveTV' })).toBeVisible();
    expect(screen.getByRole('navigation', { name: '工作台导航' })).toBeVisible();
  });

  it('未登录时沿用原登录入口并返回嵌入式短漫剧工作台', async () => {
    window.history.replaceState(null, '', '/studio?view=video&embed=1');
    auth.clearAuthSession();
    vi.mocked(auth.fetchCurrentSession).mockResolvedValue(null);
    render(<App />);

    expect(await screen.findByRole('heading', { name: '请先登录' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
    expect(new URLSearchParams(window.location.search).get('next')).toBe(
      '/studio?view=video&embed=1',
    );

    act(() => {
      auth.persistAuthSession(session);
    });
    expect(await screen.findByRole('region', { name: '短漫剧创作参数' })).toBeVisible();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: '工作台导航' })).not.toBeInTheDocument();
  });
});

describe('App 手选模型刷新恢复', () => {
  const nodeId = 'model-node';
  const old = { modelAlias: 'image-model', credentialId: 'group-default' };
  const manual = { modelAlias: old.modelAlias, credentialId: 'group-manual' };
  const newest = { modelAlias: old.modelAlias, credentialId: 'group-newest' };
  const external = { modelAlias: old.modelAlias, credentialId: 'group-external' };
  const key = `multimodal-canvas:canvas:${session.user.id}:${project.id}`;

  function documentWith(selection = old, revision = 1): CanvasDocument {
    return {
      revision,
      nodes: [imageNode(nodeId, selection.modelAlias, selection.credentialId)],
      edges: [],
    };
  }

  async function openProject(projectId = project.id) {
    window.history.replaceState(null, '', `/projects/${projectId}`);
    const app = render(<App />);
    await screen.findByRole('region', { name: '测试画布' });
    await waitFor(() => expect(view.canvas?.nodes.some((node) => node.id === nodeId)).toBe(true));
    return app;
  }

  function choose(selection: typeof manual) {
    act(() => view.canvas!.onModelChange(selection, nodeId));
  }

  function expectSelection(selection: typeof manual) {
    expect(view.canvas!.nodes.find((node) => node.id === nodeId)?.data).toMatchObject(selection);
  }

  function readDraft() {
    return JSON.parse(localStorage.getItem(key)!) as CanvasDocument;
  }

  beforeEach(() => {
    canvas = documentWith();
  });

  it('手选同名模型的另一个凭据后立即刷新，落盘并恢复完整选择', async () => {
    const app = await openProject();
    choose(manual);
    expect(readDraft().nodes[0].data).toMatchObject(manual);
    expect(canvas.nodes[0].data).toMatchObject(old);
    app.unmount();
    view.canvas = null;
    await openProject();
    expectSelection(manual);
    expect(localStorage.getItem(key + ':conflict-backup')).toBeNull();
  });

  it('已发出的旧保存响应晚于手选时，用新修订写入最新模型和凭据', async () => {
    const app = await openProject();
    const api = fetchMock.getMockImplementation()!;
    const response = pendingResponse();
    let submitted: CanvasDocument | undefined;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH' && !submitted) {
        submitted = JSON.parse(String(init.body)) as CanvasDocument;
        return response.promise;
      }
      return api(input, init);
    });
    choose(manual);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(submitted?.nodes[0].data).toMatchObject(manual));
    choose(newest);
    canvas = { ...submitted!, revision: 2 };
    await act(async () => response.resolve(json({ canvas })));
    expect(readDraft()).toMatchObject({ revision: 2, nodes: [{ data: newest }] });
    app.unmount();
    view.canvas = null;
    await openProject();
    expectSelection(newest);
  });

  it.each([true, false])(
    '刷新时旧保存先到达服务端：%s，恢复最新模型并继续保存',
    async (alreadySaved) => {
      const app = await openProject();
      const api = fetchMock.getMockImplementation()!;
      const response = pendingResponse();
      const submissions: CanvasDocument[] = [];
      fetchMock.mockImplementation((input, init) => {
        if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as CanvasDocument;
          submissions.push(body);
          if (submissions.length === 1) return response.promise;
          if (body.revision !== canvas.revision)
            return Promise.resolve(json({ revision: canvas.revision }, 409));
        }
        return api(input, init);
      });
      choose(manual);
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      await waitFor(() => expect(submissions[0]?.nodes[0].data).toMatchObject(manual));
      choose(newest);
      app.unmount();
      view.canvas = null;
      const commitOldRequest = () => {
        canvas = { ...submissions[0]!, revision: 2 };
        response.resolve(json({ canvas }));
      };
      if (alreadySaved) await act(async () => commitOldRequest());
      await openProject();
      expectSelection(newest);
      if (!alreadySaved) await act(async () => commitOldRequest());
      await waitFor(() =>
        expect(submissions.at(-1)).toMatchObject({ revision: 2, nodes: [{ data: newest }] }),
      );
      expect(canvas).toMatchObject({ revision: 3, nodes: [{ data: newest }] });
      expect(localStorage.getItem(key + ':conflict-backup')).toBeNull();
    },
  );

  it('项目默认值晚到时供新建节点使用，保留当前节点的显式选择和凭据', async () => {
    const api = fetchMock.getMockImplementation()!;
    const defaults = pendingResponse();
    fetchMock.mockImplementation((input, init) =>
      String(input).endsWith('/models/defaults')
        ? defaults.promise.then((response) => response.clone())
        : api(input, init),
    );
    const app = await openProject();
    choose(manual);
    app.unmount();
    view.canvas = null;
    await openProject();
    expectSelection(manual);
    const createBeforeDefaults = view.canvas!.onAddGenerateNode;
    await act(async () =>
      defaults.resolve(json({ defaults: { image: old }, resolvedDefaults: { image: old } })),
    );
    await waitFor(() => expect(view.canvas!.onAddGenerateNode).not.toBe(createBeforeDefaults));
    act(() => view.canvas!.onAddGenerateNode('image', { x: 400, y: 100 }));
    expect(view.canvas!.nodes.find((node) => node.id !== nodeId)?.data).toMatchObject(old);
    expectSelection(manual);
  });

  it('另一个项目的同名节点与草稿隔离，外部新修订保留冲突备份', async () => {
    const app = await openProject();
    choose(manual);
    app.unmount();
    view.canvas = null;
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      String(input).endsWith(`/projects/${secondProject.id}/canvas`) && !init?.method
        ? Promise.resolve(json({ canvas: documentWith(external) }))
        : api(input, init),
    );
    const second = await openProject(secondProject.id);
    expectSelection(external);
    expect(readDraft().nodes[0].data).toMatchObject(manual);
    second.unmount();
    view.canvas = null;
    canvas = documentWith(external, 2);
    await openProject();
    expectSelection(external);
    const backupKey = localStorage.getItem(key + ':conflict-backup')!;
    expect(JSON.parse(localStorage.getItem(backupKey)!)).toMatchObject({
      revision: 1,
      nodes: [{ data: manual }],
    });
  });
});

describe('App 失败节点的真实请求说明', () => {
  function prepareFailedRun() {
    canvas.nodes.push(videoNode('video-node', 'video-old'));
    const failed = videoRunRecord();
    const { nodes: _privateNodes, ...publicSnapshot } = failed.snapshot;
    failed.snapshot = publicSnapshot as RunSnapshot;
    projectRuns = [failed];
    return failed;
  }

  function addRequest(run: RunRecord) {
    runPromptRecords.push({
      id: 'failed-request',
      schemaVersion: 1,
      runId: run.id,
      nodeId: run.targetNodeId,
      attempt: run.attempt,
      requestIdentity: 'POST /videos#1',
      provider: 'newapi',
      modelAlias: run.modelAlias,
      mediaType: 'video',
      format: 'plain',
      parts: [{ order: 0, text: '本次失败实际发送的提示词' }],
      resources: [
        {
          assetId: 'actual-reference',
          assetVersion: 1,
          mediaType: 'image',
          role: 'referenceImage',
          sortOrder: 0,
        },
      ],
      sendStatus: 'sent',
      createdAt: run.createdAt,
    });
  }

  async function openFailedPrompt() {
    await renderCanvas();
    await waitFor(() =>
      expect(view.canvas!.nodes.find((node) => node.id === 'video-node')?.data.runStatus).toBe(
        'failed',
      ),
    );
    act(() => view.canvas!.onOpenRequestPrompt!('video-node'));
    const dialog = await screen.findByRole('dialog', { name: '生成提示词' });
    await waitFor(() => expect(dialog).toBeVisible());
    return dialog;
  }

  it('公开运行不含快照节点时仍读取同次失败请求及素材清单', async () => {
    const failed = prepareFailedRun();
    addRequest(failed);
    const dialog = await openFailedPrompt();
    expect(await within(dialog).findByText('本次失败实际发送的提示词')).toBeVisible();
    expect(within(dialog).getByText('图片 1 · 视频 0 · 音频 0')).toBeVisible();
    expect(within(dialog).queryByText(/尚未生成/)).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: /添加摘要|编辑摘要/ }),
    ).not.toBeInTheDocument();
  });

  it('失败记录缺失时仅展示明确标记的当前内容，不称尚未生成', async () => {
    prepareFailedRun();
    const dialog = await openFailedPrompt();
    expect(await within(dialog).findByText(/请求记录缺失/)).toBeVisible();
    expect(within(dialog).getByText('当前编辑内容，非历史请求')).toBeVisible();
    expect(within(dialog).getByText('生成视频')).toBeVisible();
    expect(within(dialog).queryByText(/尚未生成/)).not.toBeInTheDocument();
  });

  it('请求列表网络错误保留重试，成功后显示真实记录', async () => {
    const failed = prepareFailedRun();
    addRequest(failed);
    const api = fetchMock.getMockImplementation()!;
    let fail = true;
    fetchMock.mockImplementation((input, init) => {
      if (fail && String(input).endsWith('/request-prompts')) {
        fail = false;
        return Promise.resolve(json({ error: '请求记录暂时不可读' }, 503));
      }
      return api(input, init);
    });
    const dialog = await openFailedPrompt();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('请求记录暂时不可读');
    await userEvent.click(within(dialog).getByRole('button', { name: /重试/ }));
    expect(await within(dialog).findByText('本次失败实际发送的提示词')).toBeVisible();
  });

  it('关闭后迟到的运行请求记录不会重新打开弹窗', async () => {
    const failed = prepareFailedRun();
    addRequest(failed);
    const delayed = pendingResponse();
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      String(input).endsWith('/request-prompts') ? delayed.promise : api(input, init),
    );
    const dialog = await openFailedPrompt();
    await userEvent.click(within(dialog).getByRole('button', { name: '关闭生成提示词' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '生成提示词' })).not.toBeInTheDocument(),
    );
    await act(async () => {
      delayed.resolve(json({ records: runPromptRecords }));
    });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([input]) =>
          String(input).endsWith('/request-prompts/failed-request'),
        ),
      ).toBe(true),
    );
    expect(screen.queryByRole('dialog', { name: '生成提示词' })).not.toBeInTheDocument();
  });
});

describe('App 画布坐标保存', () => {
  const canvasPath = `/v1/projects/${project.id}/canvas`;
  const positionsPath = `${canvasPath}/positions`;
  const layoutPath = `${canvasPath}/layout`;
  const draftKey = `multimodal-canvas:canvas:${session.user.id}:${project.id}`;
  type PositionPayload = {
    revision: number;
    positions: { id: string; x: number; y: number }[];
    groupPositions?: { id: string; x: number; y: number }[];
  };

  function mockPositionApi(
    onPatch: (payload: PositionPayload) => Response | Promise<Response>,
    capability?: string,
    layoutCapability?: string,
  ) {
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (
        (String(input).endsWith(positionsPath) || String(input).endsWith(layoutPath)) &&
        init?.method === 'PATCH'
      )
        return onPatch(JSON.parse(String(init.body)));
      const response = await api(input, init);
      if (String(input).endsWith(canvasPath) && !init?.method) {
        if (capability !== undefined) response.headers.set('x-canvas-positions', capability);
        if (layoutCapability !== undefined)
          response.headers.set('x-canvas-layout', layoutCapability);
      }
      return response;
    });
  }

  function commitPositions(payload: PositionPayload) {
    const { revision, positions, groupPositions = [] } = payload;
    expect(revision).toBe(canvas.revision);
    const positionsById = new Map(positions.map(({ id, x, y }) => [id, { x, y }]));
    const groupPositionsById = new Map(groupPositions.map(({ id, x, y }) => [id, { x, y }]));
    canvas = {
      ...canvas,
      revision: revision + 1,
      nodes: canvas.nodes.map((node) => {
        const position = positionsById.get(node.id);
        return position ? { ...node, position } : node;
      }),
      ...(canvas.groups
        ? {
            groups: canvas.groups.map((group) => {
              const position = groupPositionsById.get(group.id);
              return position ? { ...group, position } : group;
            }),
          }
        : {}),
    };
    return json({
      revision: canvas.revision,
      updatedCount: positions.length,
      updatedGroupCount: groupPositions.length,
    });
  }

  function canvasWrites(path: string) {
    return fetchMock.mock.calls.filter(
      ([input, init]) => String(input).endsWith(path) && init?.method === 'PATCH',
    );
  }

  function canvasReads() {
    return fetchMock.mock.calls.filter(
      ([input, init]) =>
        String(input).endsWith(canvasPath) && (!init?.method || init.method === 'GET'),
    );
  }

  function capturePositionEvents() {
    let emit: Parameters<typeof auth.openAuthEventStream>[1];
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    return (revision: number) =>
      act(() => emit('canvas.updated', JSON.stringify({ projectId: project.id, revision })));
  }

  function moveNode(x: number, y: number) {
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'position', id: 'empty-one', position: { x, y }, dragging: false },
      ]),
    );
  }

  function moveGroup(x: number, y: number) {
    act(() => view.canvas!.onGroupInteractionStart?.('group-a', 'move'));
    act(() => view.canvas!.onTranslateGroup?.('group-a', { x, y }));
    act(() => view.canvas!.onGroupInteractionEnd?.());
  }

  function seedGroup(nodeIds: readonly string[] = []) {
    canvas.groups = [
      {
        id: 'group-a',
        name: 'Group A',
        position: { x: 10, y: 20 },
        width: 700,
        height: 500,
        nodeIds: [...nodeIds],
      },
    ];
    if (nodeIds.length === 0)
      canvas.nodes = canvas.nodes.map((node) => ({ ...node, position: { x: 1000, y: 1000 } }));
  }

  function save() {
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
  }

  it('首次加载支持坐标补丁，在途新编辑随后按新修订串行发送', async () => {
    const first = pendingResponse();
    const onPatch = vi
      .fn<(payload: PositionPayload) => Response | Promise<Response>>(commitPositions)
      .mockImplementationOnce(() => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();

    moveNode(401, 402);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    expect(onPatch.mock.calls[0]![0]).toEqual({
      revision: 1,
      positions: [{ id: 'empty-one', x: 401, y: 402 }],
    });
    expect(new Headers(canvasWrites(positionsPath)[0]![1]?.headers).has('content-encoding')).toBe(
      false,
    );
    moveNode(701, 702);
    save();
    expect(onPatch).toHaveBeenCalledTimes(1);

    await act(async () => first.resolve(commitPositions(onPatch.mock.calls[0]![0])));
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(2));
    expect(onPatch.mock.calls[1]![0]).toEqual({
      revision: 2,
      positions: [{ id: 'empty-one', x: 701, y: 702 }],
    });
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasWrites(canvasPath)).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 3 });
  });

  it.each([
    ['空组', []],
    ['含成员的组', ['empty-one', 'empty-two']],
  ] as const)('声明布局能力时用一次增量保存 %s 的位置', async (_kind, nodeIds) => {
    seedGroup(nodeIds);
    const onPatch = vi.fn(commitPositions);
    mockPositionApi(onPatch, undefined, '1');
    await renderCanvas();

    moveGroup(30, 40);
    save();
    await screen.findByRole('status', { name: '已保存到项目' });

    expect(canvasWrites(layoutPath)).toHaveLength(1);
    expect(canvasWrites(positionsPath)).toHaveLength(0);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
    expect(onPatch).toHaveBeenCalledWith({
      revision: 1,
      positions: nodeIds.map((id) => ({ id, x: 130, y: 140 })),
      groupPositions: [{ id: 'group-a', x: 40, y: 60 }],
    });
    expect(canvas.groups![0]).toMatchObject({
      position: { x: 40, y: 60 },
      width: 700,
      height: 500,
      nodeIds,
    });
    expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 2 });
  });

  it.each(['move', 'resize'] as const)('空组 %s 暂停时保留草稿，松手才自动保存', async (kind) => {
    seedGroup();
    const onPatch = vi.fn(commitPositions);
    mockPositionApi(onPatch, '1', '1');
    await renderCanvas();
    vi.useFakeTimers();
    try {
      act(() => view.canvas!.onGroupInteractionStart?.('group-a', kind));
      if (kind === 'move') act(() => view.canvas!.onTranslateGroup?.('group-a', { x: 25, y: 15 }));
      else act(() => view.canvas!.onResizeGroup?.('group-a', { width: 750, height: 550 }));
      await act(async () => vi.advanceTimersByTimeAsync(900));
      expect(canvasWrites(layoutPath)).toHaveLength(0);
      expect(canvasWrites(canvasPath)).toHaveLength(0);
      expect(JSON.parse(localStorage.getItem(draftKey)!).groups[0]).toMatchObject(
        kind === 'move' ? { position: { x: 35, y: 35 } } : { width: 750, height: 550 },
      );
      act(() => view.canvas!.onGroupInteractionEnd?.());
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(canvasWrites(layoutPath)).toHaveLength(kind === 'move' ? 1 : 0);
      expect(canvasWrites(canvasPath)).toHaveLength(kind === 'resize' ? 1 : 0);
      expect(canvas.revision).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('布局请求在途改组名，先确认坐标再用新修订保存内容', async () => {
    seedGroup(['empty-one', 'empty-two']);
    const first = pendingResponse();
    const onPatch = vi.fn((_patch: PositionPayload) => first.promise);
    mockPositionApi(onPatch, '1', '1');
    await renderCanvas();
    moveGroup(30, 40);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    act(() => view.canvas!.onRenameGroup?.('group-a', '在途改名'));
    save();
    expect(canvasWrites(canvasPath)).toHaveLength(0);
    await act(async () => first.resolve(commitPositions(onPatch.mock.calls[0]![0])));
    await waitFor(() => expect(canvas.revision).toBe(3));
    expect(canvasWrites(layoutPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(1);
    expect(canvas.groups![0]).toMatchObject({
      name: '在途改名',
      position: { x: 40, y: 60 },
      nodeIds: ['empty-one', 'empty-two'],
    });
    expect(canvas.nodes.map(({ position }) => position)).toEqual([
      { x: 130, y: 140 },
      { x: 130, y: 140 },
    ]);
  });

  it('uses a full save for mixed group metadata edits', async () => {
    seedGroup();
    mockPositionApi(vi.fn(commitPositions), undefined, '1');
    await renderCanvas();

    moveGroup(30, 40);
    act(() => view.canvas!.onRenameGroup?.('group-a', 'Renamed group'));
    save();
    await screen.findByRole('status', { name: '已保存到项目' });

    expect(canvasWrites(layoutPath)).toHaveLength(0);
    expect(canvasWrites(canvasPath)).toHaveLength(1);
    expect(canvas.groups![0]).toMatchObject({
      name: 'Renamed group',
      position: { x: 40, y: 60 },
    });
  });

  it.each([404, 501])('布局路由明确返回 %i 时降级一次并保留节点增量能力', async (status) => {
    seedGroup();
    const body =
      status === 404
        ? { statusCode: 404, error: 'Not Found', message: `Route PATCH:${layoutPath} not found` }
        : { code: 'canvas_layout_unsupported' };
    const onPatch = vi.fn(commitPositions).mockReturnValueOnce(json(body, status));
    mockPositionApi(onPatch, '1', '1');
    await renderCanvas();

    moveGroup(15, 25);
    save();
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvas.groups![0]!.position).toEqual({ x: 25, y: 45 });
    expect(canvasWrites(layoutPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(1);

    moveGroup(5, 5);
    save();
    await waitFor(() => expect(canvas.revision).toBe(3));
    expect(canvas.groups![0]!.position).toEqual({ x: 30, y: 50 });
    expect(canvasWrites(layoutPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(2);

    moveNode(600, 700);
    save();
    await waitFor(() => expect(canvas.revision).toBe(4));
    expect(canvasWrites(positionsPath)).toHaveLength(1);
  });

  it.each(['断网', '异常回执'])('布局补丁%s时先读取远端并核对草稿', async (failure) => {
    seedGroup();
    const onPatch = vi.fn((patch: PositionPayload) => {
      commitPositions(patch);
      if (failure === '断网') throw new TypeError('Failed to fetch');
      return json({ revision: 2, updatedCount: 0 });
    });
    mockPositionApi(onPatch, undefined, '1');
    await renderCanvas();
    vi.useFakeTimers();
    try {
      moveGroup(15, 25);
      await act(async () => vi.advanceTimersByTimeAsync(400));
      const pending = JSON.parse(localStorage.getItem(draftKey)!);
      expect(pending.revision).toBe(1);
      expect(pending.pendingWrites[0].groups[0].position).toEqual({ x: 25, y: 45 });
      await act(async () => vi.advanceTimersByTimeAsync(300));
      const confirmed = JSON.parse(localStorage.getItem(draftKey)!);
      expect(confirmed.revision).toBe(2);
      expect(confirmed).not.toHaveProperty('pendingWrites');
      expect(canvasWrites(layoutPath)).toHaveLength(1);
      expect(canvasWrites(canvasPath)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('坐标保存的同修订 SSE先于回执到达时省去整图读取', async () => {
    const emit = capturePositionEvents();
    const first = pendingResponse();
    const onPatch = vi.fn((_patch: PositionPayload) => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    const initialReads = canvasReads().length;
    moveNode(403, 404);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    const receipt = commitPositions(onPatch.mock.calls[0]![0]);
    emit(2);
    expect(canvasReads()).toHaveLength(initialReads);
    await act(async () => first.resolve(receipt));
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasReads()).toHaveLength(initialReads);
  });

  it('坐标保存失败后补读先到的 SSE 修订并备份本地更改', async () => {
    const emit = capturePositionEvents();
    const first = pendingResponse();
    const onPatch = vi.fn(() => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    const initialReads = canvasReads().length;
    moveNode(403, 404);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    canvas = {
      ...canvas,
      revision: 2,
      nodes: [{ ...canvas.nodes[0]!, position: { x: 503, y: 504 } }, canvas.nodes[1]!],
    };
    emit(2);
    expect(canvasReads()).toHaveLength(initialReads);
    await act(async () => first.resolve(json({ error: '坐标保存被拒绝' }, 400)));
    await screen.findByRole('status', { name: '已同步外部更新' });
    expect(canvasReads()).toHaveLength(initialReads + 1);
    expect(view.canvas!.nodes[0]!.position).toEqual({ x: 503, y: 504 });
    const backupKey = localStorage.getItem(`${draftKey}:conflict-backup`)!;
    expect(JSON.parse(localStorage.getItem(backupKey)!).nodes[0].position).toEqual({
      x: 403,
      y: 404,
    });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
  });

  it('坐标回执在途时同步更高 SSE 修订并保留本页已保存坐标', async () => {
    const emit = capturePositionEvents();
    const first = pendingResponse();
    const onPatch = vi.fn((_patch: PositionPayload) => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    const initialReads = canvasReads().length;
    moveNode(403, 404);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    const receipt = commitPositions(onPatch.mock.calls[0]![0]);
    emit(2);
    expect(canvasReads()).toHaveLength(initialReads);
    // 模拟更高 SSE 修订先于读取端可见，保存结束后仍需补读。
    emit(3);
    await waitFor(() => expect(canvasReads()).toHaveLength(initialReads + 1));
    canvas = { ...canvas, revision: 3, nodes: [...canvas.nodes, emptyNode('remote-new')] };
    await act(async () => first.resolve(receipt));
    await screen.findByRole('status', { name: '已同步外部更新' });
    expect(canvasReads()).toHaveLength(initialReads + 2);
    expect(view.canvas!.nodes[0]!.position).toEqual({ x: 403, y: 404 });
    expect(view.canvas!.nodes.map((node) => node.id)).toContain('remote-new');
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
  });

  it.each([undefined, '0', 'true'])('首次载入能力为 %s 时走全量坐标保存', async (header) => {
    mockPositionApi(() => {
      throw new Error('未声明坐标能力时不得探测 PATCH 路由');
    }, header);
    await renderCanvas();
    moveNode(321, 432);
    save();
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasWrites(positionsPath)).toHaveLength(0);
    expect(canvasWrites(canvasPath)).toHaveLength(1);
    expect(canvas.nodes[0]!.position).toEqual({ x: 321, y: 432 });
  });

  it('节点坐标和提示词一起编辑时按原合同保存整图', async () => {
    const onPatch = vi.fn(commitPositions);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    moveNode(333, 444);
    fillNode('empty-one', '坐标之外的内容编辑');
    save();
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(onPatch).not.toHaveBeenCalled();
    expect(canvasWrites(canvasPath)).toHaveLength(1);
    expect(canvas.nodes[0]).toMatchObject({
      position: { x: 333, y: 444 },
      data: { prompt: '坐标之外的内容编辑' },
    });
  });

  it.each([404, 501])('旧服务端明确返回 %i 时坐标保存只降级一次', async (status) => {
    const first = pendingResponse();
    const onPatch = vi.fn(() => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    moveNode(404, 405);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    moveNode(501, 502);
    save();

    const body =
      status === 404
        ? { statusCode: 404, error: 'Not Found', message: `Route PATCH:${positionsPath} not found` }
        : { code: 'canvas_positions_unsupported' };
    await act(async () => first.resolve(json(body, status)));
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    const fullWrites = canvasWrites(canvasPath).map(([, init]) => JSON.parse(String(init?.body)));
    expect(fullWrites).toHaveLength(2);
    expect(fullWrites.map((write) => write.revision)).toEqual([1, 2]);
    expect(fullWrites[0].nodes[0].position).toEqual({ x: 404, y: 405 });
    expect(fullWrites[1].nodes[0].position).toEqual({ x: 501, y: 502 });
  });

  it('坐标补丁业务 404 保留草稿且不降级', async () => {
    mockPositionApi(() => json({ error: '项目不存在', code: 'project_not_found' }, 404), '1');
    await renderCanvas();
    moveNode(404, 20);
    save();
    await screen.findByText('项目不存在');
    expect(view.canvas!.nodes[0]!.position).toEqual({ x: 404, y: 20 });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
  });

  it('坐标补丁 409 读取相同远端冻结提交并确认，不重复发送', async () => {
    const firstPatch = (patch: PositionPayload) => {
      commitPositions(patch);
      canvas = { ...canvas, nodes: [...canvas.nodes].reverse() };
      return json({ revision: 2 }, 409);
    };
    mockPositionApi(vi.fn(commitPositions).mockImplementationOnce(firstPatch), '1');
    await renderCanvas();
    moveNode(409, 20);
    save();
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 2 });

    moveNode(410, 21);
    save();
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasWrites(positionsPath)).toHaveLength(2);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
    expect(JSON.parse(String(canvasWrites(positionsPath)[1]![1]?.body))).toEqual({
      revision: 2,
      positions: [{ id: 'empty-one', x: 410, y: 21 }],
    });
  });

  it('同节点坐标发生 409 冲突时接纳服务端并备份本地坐标', async () => {
    mockPositionApi(() => {
      canvas = {
        ...canvas,
        revision: 2,
        nodes: [canvas.nodes[1]!, { ...canvas.nodes[0]!, position: { x: 700, y: 800 } }],
      };
      return json({ revision: 2 }, 409);
    }, '1');
    await renderCanvas();
    moveNode(601, 602);
    save();
    await screen.findByRole('status', { name: '已同步外部更新' });
    expect(view.canvas!.nodes.find((node) => node.id === 'empty-one')?.position).toEqual({
      x: 700,
      y: 800,
    });
    const backupKey = localStorage.getItem(`${draftKey}:conflict-backup`)!;
    expect(JSON.parse(localStorage.getItem(backupKey)!).nodes[0].position).toEqual({
      x: 601,
      y: 602,
    });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
  });

  it.each(['断网', '异常回执'])('坐标补丁%s后远端节点重排也能确认原提交', async (failure) => {
    const firstPatch = (patch: PositionPayload) => {
      commitPositions(patch);
      canvas = { ...canvas, nodes: [...canvas.nodes].reverse() };
      if (failure === '断网') throw new TypeError('Failed to fetch');
      return json({ revision: 2, updatedCount: 0 });
    };
    mockPositionApi(vi.fn(commitPositions).mockImplementationOnce(firstPatch), '1');
    await renderCanvas();
    vi.useFakeTimers();
    try {
      moveNode(600, 601);
      await act(async () => vi.advanceTimersByTimeAsync(400));
      const pending = JSON.parse(localStorage.getItem(draftKey)!);
      expect(pending.revision).toBe(1);
      expect(pending.pendingWrites).toHaveLength(1);
      expect(pending.pendingWrites[0].nodes[0].position).toEqual({ x: 600, y: 601 });
      expect(canvasWrites(positionsPath)).toHaveLength(1);
      expect(canvasWrites(canvasPath)).toHaveLength(0);

      await act(async () => vi.advanceTimersByTimeAsync(300));
      const confirmed = JSON.parse(localStorage.getItem(draftKey)!);
      expect(confirmed.revision).toBe(2);
      expect(confirmed).not.toHaveProperty('pendingWrites');
      expect(localStorage.getItem(`${draftKey}:conflict-backup`)).toBeNull();
      expect(view.canvas!.nodes.map(({ id }) => id)).toEqual(['empty-one', 'empty-two']);
      expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument();
      expect(canvasWrites(positionsPath)).toHaveLength(1);
      expect(canvasWrites(canvasPath)).toHaveLength(0);

      moveNode(700, 701);
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(canvasWrites(positionsPath)).toHaveLength(2);
      expect(canvasWrites(canvasPath)).toHaveLength(0);
      expect(JSON.parse(String(canvasWrites(positionsPath)[1]![1]?.body))).toEqual({
        revision: 2,
        positions: [{ id: 'empty-one', x: 700, y: 701 }],
      });
      expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('坐标回执未知期间本地重排节点仍按原合同全量保存', async () => {
    const first = pendingResponse();
    const onPatch = vi.fn((_patch: PositionPayload) => first.promise);
    mockPositionApi(onPatch, '1');
    await renderCanvas();
    moveNode(600, 601);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));

    const node = view.canvas!.nodes[1]!;
    act(() =>
      view.canvas!.onNodesChange([
        { type: 'remove', id: node.id },
        { type: 'add', item: node, index: 0 },
      ]),
    );
    expect(view.canvas!.nodes.map(({ id }) => id)).toEqual(['empty-two', 'empty-one']);
    commitPositions(onPatch.mock.calls[0]![0]);
    canvas = { ...canvas, nodes: [...canvas.nodes].reverse() };
    await act(async () => first.resolve(json({ revision: 2, updatedCount: 0 })));

    await waitFor(() => expect(canvasWrites(canvasPath)).toHaveLength(1), { timeout: 3500 });
    await screen.findByRole('status', { name: '已保存到项目' });
    const fullWrite = JSON.parse(String(canvasWrites(canvasPath)[0]![1]?.body)) as CanvasDocument;
    expect(fullWrite.revision).toBe(2);
    expect(fullWrite.nodes.map(({ id }) => id)).toEqual(['empty-two', 'empty-one']);
    expect(fullWrite.nodes[1]!.position).toEqual({ x: 600, y: 601 });
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(localStorage.getItem(`${draftKey}:conflict-backup`)).toBeNull();
  });

  it.each([false, true])(
    '重开项目时只按可确认的冻结顺序保存草稿中的坐标（多个候选顺序：%s）',
    async (ambiguousOrder) => {
      commitPositions({ revision: 1, positions: [{ id: 'empty-one', x: 401, y: 402 }] });
      const frozenWrite = { ...canvas, revision: 1 };
      const pendingWrites = ambiguousOrder
        ? [frozenWrite, { ...frozenWrite, nodes: [...frozenWrite.nodes].reverse() }]
        : [frozenWrite];
      const localPosition = ambiguousOrder ? { x: 401, y: 402 } : { x: 801, y: 802 };
      localStorage.setItem(
        draftKey,
        JSON.stringify({
          ...frozenWrite,
          nodes: [{ ...frozenWrite.nodes[0]!, position: localPosition }, frozenWrite.nodes[1]!],
          pendingWrites,
        }),
      );
      canvas = { ...canvas, nodes: [...canvas.nodes].reverse() };
      const onPatch = vi.fn(commitPositions);
      mockPositionApi(onPatch, '1');
      await renderCanvas();
      expect(view.canvas!.nodes[0]!.position).toEqual(localPosition);
      save();
      await screen.findByRole('status', { name: '已保存到项目' });
      if (ambiguousOrder) {
        expect(onPatch).not.toHaveBeenCalled();
        expect(canvasWrites(canvasPath)).toHaveLength(1);
      } else {
        expect(onPatch).toHaveBeenCalledExactlyOnceWith({
          revision: 2,
          positions: [{ id: 'empty-one', x: 801, y: 802 }],
        });
        expect(canvasWrites(canvasPath)).toHaveLength(0);
      }
      expect(canvas.nodes.find(({ id }) => id === 'empty-one')?.position).toEqual(localPosition);
      expect(localStorage.getItem(`${draftKey}:conflict-backup`)).toBeNull();
    },
  );

  it('会话切换后不接受旧坐标回执触发全量回退', async () => {
    const first = pendingResponse();
    const onPatch = vi.fn(() => first.promise);
    mockPositionApi(onPatch, '1');
    const app = await renderCanvas();
    moveNode(801, 802);
    save();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(1));
    app.unmount();
    auth.clearAuthSession();
    await act(async () => first.resolve(json({ code: 'canvas_positions_unsupported' }, 501)));
    expect(canvasWrites(positionsPath)).toHaveLength(1);
    expect(canvasWrites(canvasPath)).toHaveLength(0);
  });
});

describe('App 外部画布同步与草稿保护', () => {
  const draftKey = 'multimodal-canvas:canvas:' + session.user.id + ':' + project.id;

  function canvasRequests() {
    return fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/canvas') && init?.method === 'PATCH',
    );
  }

  function backup() {
    const key = localStorage.getItem(draftKey + ':conflict-backup');
    return key ? (JSON.parse(localStorage.getItem(key)!) as CanvasDocument) : null;
  }

  function expectNoSyncControls() {
    expect(screen.queryByRole('dialog', { name: '画布存在外部更新' })).not.toBeInTheDocument();
    for (const name of ['获取最新画布', '停止自动同步', '处理画布冲突', '恢复本地副本']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  }

  /** 事件与请求全部由本用例的内存夹具提供。 */
  function captureEvents() {
    let emit: Parameters<typeof auth.openAuthEventStream>[1];
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    return (revision: number, projectId = project.id) =>
      act(() => emit('canvas.updated', JSON.stringify({ projectId, revision })));
  }

  const referenceImage = { ...asset, latestVersion: 4 };

  function addLocalNodeWithImageMention() {
    act(() => view.canvas!.onAddGenerateNode('image', { x: 400, y: 100 }));
    const nodeId = view.canvas!.nodes.at(-1)!.id;
    act(() => view.canvas!.onResourceAttach!(referenceImage, nodeId));
    const promptDocument: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '参考 ' },
        {
          type: 'mention',
          mentionId: 'local-image-mention',
          assetId: referenceImage.id,
          assetVersion: referenceImage.latestVersion,
          label: referenceImage.name,
          mediaType: 'image',
        },
        { type: 'text', text: ' 绘制新的分镜。' },
      ],
    };
    act(() => view.canvas!.onPromptDocumentChange!(promptDocument, nodeId));
    const expected = {
      id: nodeId,
      data: {
        prompt: renderPromptDocument(promptDocument),
        promptDocument,
        resourceRefs: [
          {
            assetId: referenceImage.id,
            assetVersion: referenceImage.latestVersion,
            mediaType: 'image',
            attached: true,
          },
        ],
      },
    };
    expect(view.canvas!.nodes.find((node) => node.id === nodeId)).toMatchObject(expected);
    return expected;
  }

  it('重新聚焦读取 503 后重试同一修订，保留本地新增节点的文字和固定版本图片', async () => {
    resourceAssets = [referenceImage];
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let reads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(input).endsWith(`/v1/projects/${project.id}/canvas`) &&
        !init?.method &&
        ++reads === 1
      )
        return Promise.resolve(json({ error: 'temporary failure' }, 503));
      return api(input, init);
    });

    vi.useFakeTimers();
    try {
      const localNode = addLocalNodeWithImageMention();
      await act(async () => {
        fireEvent.focus(window);
      });
      expect(
        screen.getByRole('status', { name: '最新画布同步失败，本地内容已保留，正在自动重试' }),
      ).toBeInTheDocument();
      expect(canvasRequests()).toHaveLength(0);

      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(reads).toBe(2);
      expect(screen.getByLabelText('画布节点')).toHaveTextContent(localNode.id);
      expect(view.canvas!.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);

      await act(async () => vi.advanceTimersByTimeAsync(400));
      const writes = canvasRequests();
      expect(writes).toHaveLength(1);
      const written = JSON.parse(String(writes[0][1]?.body)) as CanvasDocument;
      expect(written.revision).toBe(1);
      expect(written.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SSE 同步无关的远端结果节点时，保留本地新增节点的文字和固定版本图片', async () => {
    const emit = captureEvents();
    const origin = imageNode('remote-origin', 'image-model');
    origin.data.prompt = '生成远端结果';
    canvas = { ...canvas, nodes: [...canvas.nodes, origin] };
    resourceAssets = [referenceImage];
    await renderCanvas();
    const remoteNode: CanvasDocument['nodes'][number] = {
      id: 'image-result-remote',
      type: 'image',
      position: { x: 720, y: 100 },
      data: {
        label: '远端生成结果',
        mode: 'source',
        mediaType: 'image',
        assetId: 'remote-result-asset',
        contentUrl: '/v1/assets/remote-result-asset/content',
        mimeType: 'image/png',
        derivedFromNodeId: origin.id,
      },
    };

    vi.useFakeTimers();
    try {
      const localNode = addLocalNodeWithImageMention();
      canvas = { ...canvas, revision: 2, nodes: [...canvas.nodes, remoteNode] };
      await act(async () => emit(2));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(canvasRequests()).toHaveLength(0);

      expect(screen.getByLabelText('画布节点')).toHaveTextContent(remoteNode.id);
      expect(screen.getByLabelText('画布节点')).toHaveTextContent(localNode.id);
      expect(view.canvas!.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);

      await act(async () => vi.advanceTimersByTimeAsync(400));
      const writes = canvasRequests();
      expect(writes).toHaveLength(1);
      const written = JSON.parse(String(writes[0][1]?.body)) as CanvasDocument;
      expect(written.revision).toBe(2);
      expect(written.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);
      expect(written.nodes.find((node) => node.id === remoteNode.id)).toMatchObject(remoteNode);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首次自动保存遇到 409 时，合并另一节点的远端编辑并按新修订自动保存一次', async () => {
    resourceAssets = [referenceImage];
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const remoteNode = emptyNode('empty-two');
    remoteNode.data.prompt = '另一节点的远端编辑';
    let conflict = false;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (!conflict && String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        conflict = true;
        canvas = { ...canvas, revision: 2, nodes: [canvas.nodes[0], remoteNode] };
        return Promise.resolve(json({ revision: 2 }, 409));
      }
      return api(input, init);
    });

    vi.useFakeTimers();
    try {
      const localNode = addLocalNodeWithImageMention();
      fillNode('empty-one', '原有节点的本地编辑');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(canvasRequests()).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(view.canvas!.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);
      expect(view.canvas!.nodes.find((node) => node.id === remoteNode.id)).toMatchObject(
        remoteNode,
      );

      await act(async () => vi.advanceTimersByTimeAsync(400));
      const writes = canvasRequests();
      expect(writes).toHaveLength(2);
      const [initial, merged] = writes.map(
        ([, init]) => JSON.parse(String(init?.body)) as CanvasDocument,
      );
      expect([initial.revision, merged.revision]).toEqual([1, 2]);
      expect(merged.nodes.find((node) => node.id === localNode.id)).toMatchObject(localNode);
      expect(merged.nodes.find((node) => node.id === remoteNode.id)).toMatchObject(remoteNode);
      expect(merged.nodes.find((node) => node.id === 'empty-one')?.data.prompt).toBe(
        '原有节点的本地编辑',
      );
      expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('站点配额已满仍能加载项目，服务端也失败时不误报草稿已保存', async () => {
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'multimodal-canvas:project-id' || key === draftKey)
        throw new DOMException('存储已满', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await renderCanvas();
    expect(screen.getByRole('status', { name: '已从项目恢复' })).toBeInTheDocument();
    saveFailure = '模拟网络故障';
    fillNode('empty-one', '尚未保存的内容');
    act(() => window.dispatchEvent(new Event('pagehide')));
    await screen.findByText('本地草稿保存失败：浏览器存储空间不足；请手动保存到项目');
    await screen.findByRole('status', { name: '项目保存失败，请重试' });
    expect(view.canvas!.nodes[0].data.prompt).toBe('尚未保存的内容');
    expect(localStorage.getItem(draftKey)).toBeNull();
    saveFailure = null;
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvas.nodes[0].data.prompt).toBe('尚未保存的内容');
  });

  it.each([
    { remoteSaved: true, recovery: '远端已写入时自动确认' },
    { remoteSaved: false, recovery: '远端未写入时继续保存新编辑' },
  ])('自动保存断网保留草稿且不重复提交：$recovery', async ({ remoteSaved }) => {
    const api = fetchMock.getMockImplementation()!;
    const canvasPath = `/v1/projects/${project.id}/canvas`;
    let offline = false;
    let reconnectedReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/auth/me' && method === 'GET') {
        return json({ ...session, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (url.pathname === '/v1/account/newapi' && method === 'GET') {
        return json({
          account: { issuer: '', externalUserId: '', status: 'unlinked', groups: [], links: {} },
        });
      }
      if (!String(input).endsWith(canvasPath)) return api(input, init);
      if (method === 'PATCH') {
        const write = JSON.parse(String(init?.body)) as CanvasDocument;
        if (offline) {
          if (remoteSaved) canvas = { ...write, revision: 2 };
          throw new TypeError('Failed to fetch');
        }
        if (write.revision !== canvas.revision) return json({ revision: canvas.revision }, 409);
      } else {
        if (offline) throw new TypeError('Failed to fetch');
        reconnectedReads += 1;
      }
      return api(input, init);
    });
    await renderCanvas();
    reconnectedReads = 0;
    offline = true;

    const unconfirmedState = '网络连接中断，画布保存未确认，请在连接恢复后手动保存';
    vi.useFakeTimers();
    try {
      fillNode('empty-one', '断网时自动保存的草稿');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      const writes = canvasRequests();
      expect(writes).toHaveLength(1);
      const first = JSON.parse(String(writes[0][1]?.body)) as CanvasDocument;
      expect(first.revision).toBe(1);
      expect(first.nodes[0].data.prompt).toBe('断网时自动保存的草稿');
      expect(view.canvas!.nodes[0].data.prompt).toBe('断网时自动保存的草稿');
      expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({
        revision: 1,
        nodes: [{ data: { prompt: '断网时自动保存的草稿' } }, expect.anything()],
        pendingWrites: [first],
      });
      expect(screen.getByRole('status', { name: unconfirmedState })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument();

      // 节点运行时选中变化会重新排队自动保存，但没有改动持久化内容。
      act(() => view.canvas!.onNodesChange([{ type: 'select', id: 'empty-one', selected: true }]));
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(canvasRequests()).toHaveLength(1);

      offline = false;
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(reconnectedReads).toBe(1);
      expect(canvasRequests()).toHaveLength(1);
      if (remoteSaved) {
        expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument();
        expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 2 });
        expect(JSON.parse(localStorage.getItem(draftKey)!)).not.toHaveProperty('pendingWrites');
      } else {
        expect(screen.getByRole('status', { name: unconfirmedState })).toBeInTheDocument();
        fillNode('empty-one', '网络恢复后的新编辑');
        await act(async () => vi.advanceTimersByTimeAsync(400));
        const recovered = canvasRequests();
        expect(recovered).toHaveLength(2);
        expect(JSON.parse(String(recovered[1][1]?.body))).toMatchObject({
          revision: 1,
          nodes: [{ data: { prompt: '网络恢复后的新编辑' } }, expect.anything()],
        });
        expect(canvas.revision).toBe(2);
        expect(canvas.nodes[0].data.prompt).toBe('网络恢复后的新编辑');
        expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument();
      }
      expectNoSyncControls();
    } finally {
      vi.useRealTimers();
    }
  });

  it('干净画布收到新修订后显示外部节点与连线，不回写画布', async () => {
    const emit = captureEvents();
    await renderCanvas();
    canvas = {
      ...canvas,
      revision: 2,
      nodes: [...canvas.nodes, emptyNode('external-node')],
      edges: [
        {
          id: 'external-edge',
          sourceNodeId: 'empty-one',
          targetNodeId: 'external-node',
          sourceHandle: 'output:content',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    emit(2);
    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toContain('external-node'),
    );
    expect(view.canvas!.edges[0]).toMatchObject({
      id: 'external-edge',
      source: 'empty-one',
      target: 'external-node',
    });
    expect(canvasRequests()).toHaveLength(0);
    expect(screen.getByRole('status', { name: '已同步外部更新' })).toBeInTheDocument();
    expectNoSyncControls();
  });

  it('读取外部更新期间的新编辑先备份，再自动接纳最新画布', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const pending = pendingResponse();
    let first = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && !init?.method && first) {
        first = false;
        return pending.promise;
      }
      return api(input, init);
    });
    emit(2);
    fillNode('empty-one', '请求期间的新草稿');
    canvas = { ...canvas, revision: 2, nodes: [emptyNode('remote-only')] };
    await act(async () => pending.resolve(json({ canvas })));
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('remote-only'));
    expect(backup()?.nodes[0].data.prompt).toBe('请求期间的新草稿');
    expect(canvasRequests()).toHaveLength(0);
    expectNoSyncControls();
  });

  it.each([false, true])('丢弃乱序响应与其他项目的事件（旧读取失败=%s）', async (failRead) => {
    const emit = captureEvents();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const pending: ReturnType<typeof pendingResponse>[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && !init?.method) {
        const response = pendingResponse();
        pending.push(response);
        return response.promise;
      }
      return api(input, init);
    });
    emit(20, 'other-project');
    expect(pending).toHaveLength(0);
    emit(2);
    emit(3);
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () =>
      pending[1].resolve(
        json({ canvas: { ...canvas, revision: 3, nodes: [emptyNode('newest')] } }),
      ),
    );
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('newest'));
    await act(async () =>
      pending[0].resolve(
        failRead
          ? json({ error: 'obsolete failure' }, 503)
          : json({ canvas: { ...canvas, revision: 2, nodes: [emptyNode('obsolete')] } }),
      ),
    );
    expect(view.canvas!.nodes[0].id).toBe('newest');
    expect(screen.getByRole('status', { name: '已同步外部更新' })).toBeInTheDocument();
    emit(2);
    expect(pending).toHaveLength(2);
  });

  it('默认备份本地差异，后续更新与重新打开均自动同步且保留独立副本', async () => {
    const emit = captureEvents();
    const app = await renderCanvas();
    fillNode('empty-one', '可取回的本地编辑');
    canvas = { revision: 2, nodes: [emptyNode('remote-at-event')], edges: [] };
    emit(2);
    await screen.findByRole('status', { name: '正在同步最新画布' });
    canvas = { ...canvas, revision: 3, nodes: [emptyNode('latest-at-load')] };
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-at-load'));
    expect(JSON.parse(localStorage.getItem(draftKey)!).revision).toBe(3);
    const backupKey = localStorage.getItem(draftKey + ':conflict-backup')!;
    expect(backup()?.nodes[0].data.prompt).toBe('可取回的本地编辑');
    canvas = { ...canvas, revision: 4, nodes: [emptyNode('next-update')] };
    emit(4);
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('next-update'));
    expect(localStorage.getItem(draftKey + ':conflict-backup')).toBe(backupKey);
    app.unmount();
    await renderCanvas(1);
    expect(view.canvas!.nodes[0].id).toBe('next-update');
    expect(backup()?.nodes[0].data.prompt).toBe('可取回的本地编辑');
    expect(canvasRequests()).toHaveLength(0);
    expectNoSyncControls();
  });

  it.each([undefined, 'false', 'true'])(
    '首次打开默认同步远端，兼容旧同步设置 %s',
    async (preference) => {
      const local = structuredClone(canvas);
      local.nodes[0].data.prompt = '上次未保存的草稿';
      localStorage.setItem(draftKey, JSON.stringify(local));
      if (preference) localStorage.setItem(draftKey + ':follow-remote', preference);
      canvas = { revision: 5, nodes: [emptyNode('latest-on-open')], edges: [] };
      await renderCanvas(1);
      expect(view.canvas!.nodes[0].id).toBe('latest-on-open');
      expect(backup()?.nodes[0].data.prompt).toBe('上次未保存的草稿');
      expect(JSON.parse(localStorage.getItem(draftKey)!).revision).toBe(5);
      expect(canvasRequests()).toHaveLength(0);
      expectNoSyncControls();
    },
  );

  it.each(['初次', '后续'])('%s备份失败保留草稿，存储恢复后自动同步且不弹窗', async (stage) => {
    const emit = captureEvents();
    if (stage === '初次') {
      const local = structuredClone(canvas);
      local.nodes[0].data.prompt = '备份失败时必须保留';
      localStorage.setItem(draftKey, JSON.stringify(local));
    } else {
      await renderCanvas();
      fillNode('empty-one', '备份失败时必须保留');
    }
    const store = Storage.prototype.setItem;
    let failing = true;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (failing && key.includes(':conflict-backup:')) throw new Error('模拟存储已满');
      store.call(this, key, value);
    });
    canvas = { revision: 2, nodes: [emptyNode('remote-only')], edges: [] };
    if (stage === '初次') await renderCanvas(1);
    else emit(2);
    await screen.findByRole('status', { name: '最新画布同步失败，本地内容已保留，正在自动重试' });
    expect(view.canvas!.nodes[0].data.prompt).toBe('备份失败时必须保留');
    expect(backup()).toBeNull();
    expect(canvasRequests()).toHaveLength(0);
    expectNoSyncControls();
    failing = false;
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('remote-only'), { timeout: 4000 });
    expect(backup()?.nodes[0].data.prompt).toBe('备份失败时必须保留');
  });

  it('初次远端读取失败保留草稿，网络恢复后自动同步', async () => {
    const local = structuredClone(canvas);
    local.nodes[0].data.prompt = '断网前的草稿';
    localStorage.setItem(draftKey, JSON.stringify(local));
    const api = fetchMock.getMockImplementation()!;
    let failing = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (failing && String(input).endsWith('/canvas') && !init?.method)
        return Promise.resolve(json({ error: 'temporary failure' }, 503));
      return api(input, init);
    });
    await renderCanvas(1);
    expect(view.canvas!.nodes[0].data.prompt).toBe('断网前的草稿');
    expect(canvasRequests()).toHaveLength(0);
    canvas = { revision: 3, nodes: [emptyNode('latest-after-reconnect')], edges: [] };
    failing = false;
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-after-reconnect'), {
      timeout: 4000,
    });
    expect(backup()?.nodes[0].data.prompt).toBe('断网前的草稿');
    expectNoSyncControls();
  });

  it('首次 GET 失败后重试到同一修订，保留并自动保存本地草稿', async () => {
    const local = structuredClone(canvas);
    local.nodes[0].data.prompt = '离线编辑的同版本草稿';
    localStorage.setItem(draftKey, JSON.stringify(local));
    const api = fetchMock.getMockImplementation()!;
    let reads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && !init?.method && ++reads === 1)
        return Promise.resolve(json({ error: 'temporary failure' }, 503));
      return api(input, init);
    });

    await renderCanvas(1);
    expect(view.canvas!.nodes[0]).toMatchObject(local.nodes[0]);
    expect(canvasRequests()).toHaveLength(0);

    await screen.findByRole('status', { name: '已保存到项目' }, { timeout: 4000 });
    expect(reads).toBe(2);
    expect(view.canvas!.nodes[0]).toMatchObject(local.nodes[0]);
    const writes = canvasRequests();
    expect(writes).toHaveLength(1);
    const written = JSON.parse(String(writes[0][1]?.body)) as CanvasDocument;
    expect(written.revision).toBe(local.revision);
    expect(written.nodes[0]).toMatchObject(local.nodes[0]);
  });

  it('重新聚焦读取失败后自动重试，不需要点击同步', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let failing = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (failing && String(input).endsWith('/canvas') && !init?.method)
        return Promise.resolve(json({ error: 'temporary failure' }, 503));
      return api(input, init);
    });
    fireEvent.focus(window);
    await screen.findByRole('status', { name: '最新画布同步失败，本地内容已保留，正在自动重试' });
    canvas = { revision: 2, nodes: [emptyNode('latest-after-retry')], edges: [] };
    failing = false;
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-after-retry'), {
      timeout: 4000,
    });
    expect(canvasRequests()).toHaveLength(0);
    expectNoSyncControls();
  });

  it.each(['none', 'http', 'network'])(
    '保存409自动备份并同步，不覆盖远端（读取失败类型=%s）',
    async (readFailure) => {
      await renderCanvas();
      const api = fetchMock.getMockImplementation()!;
      let conflicted = false;
      let failedRead = false;
      fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
          conflicted = true;
          canvas = { revision: 7, nodes: [emptyNode('latest-after-409')], edges: [] };
          return Promise.resolve(json({ revision: 7 }, 409));
        }
        if (
          String(input).endsWith('/canvas') &&
          !init?.method &&
          conflicted &&
          readFailure !== 'none' &&
          !failedRead
        ) {
          failedRead = true;
          if (readFailure === 'network') return Promise.reject(new TypeError('模拟网络离线'));
          return Promise.resolve(json({ error: 'temporary failure' }, 503));
        }
        return api(input, init);
      });
      fillNode('empty-one', '409前的编辑');
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      if (readFailure !== 'none') {
        await screen.findByRole('status', {
          name: '最新画布同步失败，本地内容已保留，正在自动重试',
        });
        expect(view.canvas!.nodes[0].data.prompt).toBe('409前的编辑');
      }
      await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-after-409'), {
        timeout: 4000,
      });
      expect(backup()?.nodes[0].data.prompt).toBe('409前的编辑');
      expect(canvasRequests()).toHaveLength(1);
      expectNoSyncControls();
    },
  );

  it('自动同步等待保存回执，不被迟到旧回执回退，后续保存使用最新修订', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const saved = pendingResponse();
    let submitted: CanvasDocument | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH' && !submitted) {
        submitted = JSON.parse(String(init.body));
        return saved.promise;
      }
      return api(input, init);
    });
    fillNode('empty-one', '保存中的本地草稿');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(canvasRequests()).toHaveLength(1));
    canvas = { revision: 3, nodes: [emptyNode('latest-after-save')], edges: [] };
    emit(3);
    await screen.findByRole('status', { name: '正在同步最新画布' });
    expect(view.canvas!.nodes[0].data.prompt).toBe('保存中的本地草稿');
    fillNode('empty-one', '回执前继续编辑的草稿');
    await act(async () => saved.resolve(json({ canvas: { ...submitted, revision: 2 } })));
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-after-save'));
    expect(backup()?.nodes[0].data.prompt).toBe('回执前继续编辑的草稿');
    fillNode('latest-after-save', '基于最新修订继续编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(canvasRequests()).toHaveLength(2));
    expect(JSON.parse(String(canvasRequests()[1][1]?.body)).revision).toBe(3);
    await screen.findByRole('status', { name: '已保存到项目' });
    expectNoSyncControls();
  });

  it('自动同步等待正在输入的编辑框结束，再接纳最新画布', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const editor = document.createElement('textarea');
    document.body.append(editor);
    editor.focus();
    canvas = { revision: 2, nodes: [emptyNode('latest-after-edit')], edges: [] };
    emit(2);
    await screen.findByRole('status', { name: '等待编辑结束后同步最新画布' });
    expect(view.canvas!.nodes[0].id).toBe('empty-one');
    expectNoSyncControls();
    editor.blur();
    editor.remove();
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest-after-edit'));
    expect(canvasRequests()).toHaveLength(0);
  });

  it('离开画布后不执行等待最新版本读取的保存请求', async () => {
    const emit = captureEvents();
    const app = await renderCanvas();
    fillNode('empty-one', '离开前的本地编辑');
    canvas = { revision: 2, nodes: [emptyNode('remote-after-leave')], edges: [] };
    const api = fetchMock.getMockImplementation()!;
    const latest = pendingResponse();
    let reads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && !init?.method && ++reads > 1) return latest.promise;
      return api(input, init);
    });
    emit(2);
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    app.unmount();
    await act(async () => latest.resolve(json({ canvas })));
    expect(canvasRequests()).toHaveLength(0);
  });

  it('本页保存的SSE先于回执到达时不误触发远端替换', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const saved = pendingResponse();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        canvas = { ...JSON.parse(String(init.body)), revision: 2 };
        return saved.promise;
      }
      return api(input, init);
    });
    fillNode('empty-one', '本次提交');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(canvasRequests()).toHaveLength(1));
    emit(2);
    await act(async () => saved.resolve(json({ canvas })));
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasRequests()).toHaveLength(1);
    expect(backup()).toBeNull();
    expectNoSyncControls();
  });

  it('StrictMode 首载只取一次整图，切换项目复用路由已加载的项目列表', async () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    await waitFor(() => expect(view.canvas?.nodes[0]?.id).toBe('empty-one'));
    const reads = (suffix: string) =>
      fetchMock.mock.calls.filter(
        ([input, init]) => String(input).endsWith(suffix) && !init?.method,
      );
    expect(reads('/canvas')).toHaveLength(1);
    const listReads = reads('/v1/projects').length;
    expect(listReads).toBeGreaterThan(0);
    canvas = { revision: 1, nodes: [emptyNode('other')], edges: [] };
    act(() => {
      window.history.pushState(null, '', '/projects/' + secondProject.id);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(view.canvas?.nodes[0]?.id).toBe('other'));
    expect(reads('/v1/projects')).toHaveLength(listReads);
    expect(reads('/canvas')).toHaveLength(2);
  });

  it('首载未完成就离开会中止旧整图，再次进入同项目仍能加载最新画布', async () => {
    const first = pendingResponse();
    const api = fetchMock.getMockImplementation()!;
    let oldSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + project.id + '/canvas') && !oldSignal) {
        oldSignal = init?.signal;
        return first.promise;
      }
      return api(input, init);
    });
    const visit = (id: string) =>
      act(() => {
        window.history.pushState(null, '', '/projects/' + id);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
    render(<App />);
    await waitFor(() => expect(oldSignal?.aborted).toBe(false));
    canvas = { revision: 1, nodes: [emptyNode('other')], edges: [] };
    visit(secondProject.id);
    await waitFor(() => expect(view.canvas?.nodes[0]?.id).toBe('other'));
    expect(oldSignal?.aborted).toBe(true);
    canvas = { revision: 3, nodes: [emptyNode('current')], edges: [] };
    visit(project.id);
    await waitFor(() => expect(view.canvas?.nodes[0]?.id).toBe('current'));
    const obsolete = json({ canvas: { ...canvas, nodes: [emptyNode('obsolete')] } });
    const parse = vi.spyOn(obsolete, 'json');
    await act(async () => first.resolve(obsolete));
    expect(parse).not.toHaveBeenCalled();
    expect(view.canvas!.nodes[0].id).toBe('current');
  });

  it('历史导航快速返回同一项目时等旧保存落盘，其他项目不等待且不解析旧页回执', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const saved = pendingResponse();
    const firstProject = '/projects/' + project.id + '/canvas';
    const other = { revision: 1, nodes: [emptyNode('other')], edges: [] };
    let reads = 0;
    let submitted: CanvasDocument | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + secondProject.id + '/canvas'))
        return Promise.resolve(json({ canvas: other }));
      if (String(input).endsWith(firstProject)) {
        if (init?.method === 'PATCH' && !submitted) {
          submitted = JSON.parse(String(init.body));
          return saved.promise;
        }
        if (!init?.method) reads++;
      }
      return api(input, init);
    });
    fillNode('empty-one', '上一页提交的编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(submitted).toBeDefined());
    const visit = async (id: string) =>
      act(async () => {
        window.history.pushState(null, '', '/projects/' + id);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
    await visit(secondProject.id);
    await waitFor(() => expect(view.canvas?.nodes[0]?.id).toBe('other'));
    await visit(project.id);
    expect(reads).toBe(0);
    canvas = { ...submitted!, revision: 2 };
    const receipt = json({ canvas });
    const parse = vi.spyOn(receipt, 'json');
    await act(async () => saved.resolve(receipt));
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.prompt).toBe('上一页提交的编辑'));
    expect(reads).toBe(1);
    expect(parse).not.toHaveBeenCalled();
    expect(canvasRequests()).toHaveLength(1);
    fillNode('empty-one', '返回后继续编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(canvasRequests()).toHaveLength(2));
    expect(JSON.parse(String(canvasRequests()[1][1]?.body)).revision).toBe(2);
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(backup()).toBeNull();
  });

  it.each([
    ['手动', '成功'],
    ['自动', '成功'],
    ['手动', '断网'],
  ])('历史导航等待超时后旧页%s保存%s，只对当前页核对且不重复提交', async (mode, outcome) => {
    await renderCanvas();
    const pending = pendingResponse();
    const api = fetchMock.getMockImplementation()!;
    let reads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/projects/' + project.id + '/canvas')) {
        if (init?.method === 'PATCH') {
          if (canvasRequests().length === 1) return pending.promise;
          return api(input, init);
        }
        reads++;
      }
      return api(input, init);
    });
    vi.useFakeTimers();
    try {
      fillNode('empty-one', '未确认的本地修改');
      if (mode === '自动') {
        // 300ms 时的本地草稿已经落盘，尚不包含 400ms 才发出的 PATCH。
        await act(async () => vi.advanceTimersByTimeAsync(400));
      } else {
        fireEvent.keyDown(window, { key: 's', ctrlKey: true });
        await act(async () => vi.advanceTimersByTimeAsync(0));
      }
      expect(canvasRequests()).toHaveLength(1);
      const visit = async (id: string) =>
        act(async () => {
          window.history.pushState(null, '', '/projects/' + id);
          window.dispatchEvent(new PopStateEvent('popstate'));
          await vi.advanceTimersByTimeAsync(0);
        });
      await visit(secondProject.id);
      await visit(project.id);
      await visit(secondProject.id);
      await visit(project.id);
      expect(reads).toBe(0);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(reads).toBe(1);
      expect(view.canvas?.nodes[0]?.data.prompt).toBe('未确认的本地修改');
      expect(canvasRequests()).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(1200));
      expect(canvasRequests()).toHaveLength(1);
      if (outcome === '成功') {
        canvas = { ...JSON.parse(String(canvasRequests()[0][1]?.body)), revision: 2 };
        await act(async () => pending.resolve(json({ canvas })));
        expect(JSON.parse(localStorage.getItem(draftKey)!)).toMatchObject({ revision: 2 });
        await act(async () => vi.advanceTimersByTimeAsync(500));
        expect(canvasRequests()).toHaveLength(1);
        fillNode('empty-one', '继续新的编辑');
        fireEvent.keyDown(window, { key: 's', ctrlKey: true });
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(JSON.parse(String(canvasRequests()[1][1]?.body)).revision).toBe(2);
        expect(backup()).toBeNull();
        return;
      }
      await act(async () => pending.reject(new TypeError('Failed to fetch')));
      expect(view.canvas?.nodes[0]?.data.prompt).toBe('未确认的本地修改');
      expect(
        screen.getByRole('status', { name: '先前的保存尚未确认，请手动保存到项目' }),
      ).toBeVisible();
      expect(canvasRequests()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('隐藏标签收多次修订和出图，保留终态并在恢复可见时只刷新一次画布和资源', async () => {
    let emit!: Parameters<typeof auth.openAuthEventStream>[1];
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    await renderCanvas();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    fetchMock.mockClear();
    const reads = (suffix: string) =>
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          new URL(String(input), location.href).pathname.endsWith(suffix) && !init?.method,
      );
    const resultAsset = { assetId: 'hidden-result', version: 1, contentUrl: '/hidden-result' };
    const run = runRecord({ targetNodeId: 'empty-one', status: 'running', error: undefined });
    await act(async () => {
      emit('run.updated', JSON.stringify(run));
      for (const revision of [2, 4, 3, 4]) {
        emit('canvas.updated', JSON.stringify({ projectId: project.id, revision }));
      }
      emit(
        'run.updated',
        JSON.stringify({
          ...run,
          status: 'succeeded',
          progress: 100,
          updatedAt: '2026-10-02T00:01:00Z',
          result: { asset: resultAsset, imageAssets: [resultAsset] },
        }),
      );
    });
    expect(view.canvas!.nodes[0].data.runStatus).toBe('succeeded');
    expect(reads('/canvas')).toHaveLength(0);
    expect(reads('/assets')).toHaveLength(0);
    canvas = { ...canvas, revision: 4, nodes: [...canvas.nodes, emptyNode('new-result')] };
    visibility.mockReturnValue('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(view.canvas!.nodes.at(-1)?.id).toBe('new-result'));
    expect(reads('/canvas')).toHaveLength(1);
    expect(reads('/assets')).toHaveLength(1);
    expect(canvasRequests()).toHaveLength(0);
  });

  it('隐藏期间仅记最高修订，回前台首读仍旧时会补读且不覆盖本地编辑', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    emit(5);
    emit(3);
    canvas = { ...canvas, revision: 3, nodes: [emptyNode('intermediate')] };
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(view.canvas!.nodes[0].id).toBe('empty-one');
    fillNode('empty-one', '前台刚填写的内容');
    canvas = { ...canvas, revision: 5, nodes: [emptyNode('latest')] };
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('latest'));
    expect(backup()?.nodes[0]?.data.prompt).toBe('前台刚填写的内容');
    expect(canvasRequests()).toHaveLength(0);
  });

  it('切换项目后忽略原项目迟到的画布读取', async () => {
    const emit = captureEvents();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const old = pendingResponse();
    let oldSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/projects/' + project.id + '/canvas') && !init?.method) {
        oldSignal = init?.signal;
        return old.promise;
      }
      return api(input, init);
    });
    emit(2);
    canvas = { revision: 1, nodes: [emptyNode('second-project-node')], edges: [] };
    act(() => {
      window.history.pushState(null, '', '/projects/' + secondProject.id);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(view.canvas!.nodes[0]?.id).toBe('second-project-node'));
    expect(oldSignal?.aborted).toBe(true);
    const streams = vi.mocked(auth.openAuthEventStream).mock.calls;
    const previous = streams.find(([url]) => String(url).endsWith('/' + project.id + '/events'));
    expect(previous?.[2]?.aborted).toBe(true);
    expect(streams.at(-1)?.[2]?.aborted).toBe(false);
    await act(async () =>
      old.resolve(
        json({ canvas: { revision: 2, nodes: [emptyNode('old-project-node')], edges: [] } }),
      ),
    );
    expect(view.canvas!.nodes[0].id).toBe('second-project-node');
  });

  it('弱网连续多次断连后遇 409，仍从 pendingCanvasWrites 识别已落盘提交并保留全部新增节点', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let patchCount = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        patchCount += 1;
        const body = JSON.parse(String(init.body)) as CanvasDocument;
        if (patchCount === 1) {
          // 首次提交已在服务端落盘为 rev 2，但客户端收到网络中断。
          canvas = { ...body, revision: 2 };
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (patchCount === 2 || patchCount === 3) {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (body.revision !== canvas.revision) {
          return Promise.resolve(json({ revision: canvas.revision }, 409));
        }
        canvas = { ...body, revision: canvas.revision + 1 };
        return Promise.resolve(json({ canvas }));
      }
      return api(input, init);
    });

    vi.useFakeTimers();
    try {
      const addNode = (id: string) =>
        act(() => view.canvas!.onNodesChange([{ type: 'add', item: emptyNode(id) }]));

      addNode('added-node-1');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(patchCount).toBe(1);

      addNode('added-node-2');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(patchCount).toBe(2);

      addNode('added-node-3');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(patchCount).toBe(3);

      addNode('added-node-4');
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(patchCount).toBe(4);

      // 409 同步识别 rev 2 来自 pendingCanvasWrites 后，按 rev 2 自动重存全部节点。
      await act(async () => vi.advanceTimersByTimeAsync(600));
      expect(patchCount).toBe(5);
      expect(canvas.revision).toBe(3);
      const savedIds = canvas.nodes.map((node) => node.id);
      expect(savedIds).toEqual(
        expect.arrayContaining(['added-node-1', 'added-node-2', 'added-node-3', 'added-node-4']),
      );
      expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('大画布 PATCH 自动启用 gzip 压缩且解压内容与文档一致', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let capturedEncoding: string | null = null;
    let capturedBody: BodyInit | null | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        const headers = new Headers(init.headers);
        capturedEncoding = headers.get('content-encoding');
        capturedBody = init.body;
        return Promise.resolve(json({ canvas: { ...canvas, revision: canvas.revision + 1 } }));
      }
      return api(input, init);
    });

    const largePrompt = 'A'.repeat(20_000);
    fillNode('empty-one', largePrompt);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });

    await waitFor(() => expect(capturedBody).toBeTruthy());
    expect(capturedEncoding).toBe('gzip');
    const rawBytes = new Uint8Array(await new Response(capturedBody).arrayBuffer());
    const decoded = JSON.parse(gunzipSync(rawBytes).toString('utf8')) as CanvasDocument;
    expect(decoded.nodes.find((node) => node.id === 'empty-one')?.data.prompt).toBe(largePrompt);
  });
});

describe('App 资源抽屉集成', () => {
  const uploadedAsset = { ...asset, id: 'uploaded-asset', name: 'uploaded.png', sizeBytes: 3 };

  function canvasUploadFile(name: string, read?: () => Promise<ArrayBuffer>) {
    const bytes = new Uint8Array([1, 2, 3]);
    const file = new File([bytes], name, { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', { value: read ?? (async () => bytes.buffer) });
    return file;
  }

  function completeCanvasUpload() {
    resourceAssets = [uploadedAsset, ...resourceAssets];
    return json({ asset: uploadedAsset });
  }

  function mockCanvasUpload(
    complete: (name: string) => Response | Promise<Response>,
    failingName?: string,
    inlineCompletion = false,
  ) {
    const api = fetchMock.getMockImplementation()!;
    const initBodies: Record<string, unknown>[] = [];
    const completeBodies: Record<string, unknown>[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/assets/uploads/init' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        initBodies.push(body);
        if (failingName && body.name === failingName) {
          return json({ error: '合成文件上传失败' }, 500);
        }
        return json({
          uploadId: 'test-upload',
          uploadUrl: inlineCompletion ? '/v1/assets/uploads/test-upload' : '/test-upload',
          ...(inlineCompletion ? { inlineCompletion } : {}),
          completeUrl: '/v1/assets/uploads/complete',
        });
      }
      if (path === '/v1/assets/uploads/complete' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        completeBodies.push(body);
        return complete(String(body.name));
      }
      return api(input, init);
    });
    const createRequest = () => {
      const request = {
        open: vi.fn(),
        send: vi.fn<(file: File | FormData) => void>(),
        setRequestHeader: vi.fn(),
        getAllResponseHeaders: vi.fn(() => 'content-type: application/json\r\n'),
        responseText: '',
        abort: vi.fn((): void => {
          request.onabort?.();
          request.onloadend?.();
        }),
        status: 200,
        upload: {
          onprogress: null as ((event: ProgressEvent) => void) | null,
          onload: null as (() => void) | null,
        },
        onload: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onloadend: null as (() => void) | null,
      };
      return request;
    };
    const request = createRequest();
    const requests: (typeof request)[] = [];
    vi.stubGlobal(
      'XMLHttpRequest',
      vi.fn(function () {
        const next = requests.length ? createRequest() : request;
        requests.push(next);
        return next;
      }),
    );
    return { request, requests, initBodies, completeBodies };
  }

  it('50 个资源与已选节点连续 20 次位置更新保持侧栏和编辑回调稳定', async () => {
    resourceAssets = Array.from({ length: 50 }, (_, index) => ({
      ...asset,
      id: 'drag-asset-' + index,
    }));
    await renderCanvas();
    await waitFor(() => expect(view.resource!.assets).toHaveLength(50));
    const resourceChanges: Partial<Record<keyof ComponentProps<typeof ResourcePanel>, number>> = {};
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[0]));
    await waitFor(() => expect(view.canvas!.skillLibraryLoading).toBe(false));
    expect(view.canvas!.selectedNode?.id).toBe('empty-one');
    const canvasChanges = {
      onRunNode: 0,
      // 复刻入口经 Context 传给全部节点，位置帧不能更换引用而广播重渲。
      onRecreateVideo: 0,
      onOpenSkillWorkbench: 0,
      onRetryNode: 0,
      onRecoverNode: 0,
      onNodeLabelChange: 0,
      onNodeEnabledChange: 0,
      onPromptDocumentChange: 0,
      onConnectedResourceRename: 0,
      onResourceRemove: 0,
      onResourceAttach: 0,
      onPromptSkillChange: 0,
      onUploadResource: 0,
      onParametersChange: 0,
      onGenerationCountChange: 0,
      onBatchExpandedChange: 0,
      onCompletionActionChange: 0,
      onVideoModeChange: 0,
      onCompletionTargetNodeIdChange: 0,
      onModelChange: 0,
      onInferenceStrengthChange: 0,
      nodeContentHandlers: 0,
    };
    const expectedCanvasChanges = { ...canvasChanges };
    let previousResource = view.resource!;
    let previousCanvas = view.canvas!;

    for (let frame = 1; frame <= 20; frame += 1) {
      const position = { x: 100 + frame, y: 100 + frame * 2 };
      act(() =>
        view.canvas!.onNodesChange([
          { type: 'position', id: 'empty-one', position, dragging: true },
        ]),
      );
      expect(view.canvas!.nodes).not.toBe(previousCanvas.nodes);
      expect(view.canvas!.nodes.find((node) => node.id === 'empty-one')!.position).toEqual(
        position,
      );
      for (const key of Object.keys(previousResource) as Array<keyof typeof previousResource>) {
        if (!Object.is(previousResource[key], view.resource![key])) {
          resourceChanges[key] = (resourceChanges[key] ?? 0) + 1;
        }
      }
      for (const key of Object.keys(canvasChanges) as Array<keyof typeof canvasChanges>) {
        if (previousCanvas[key] !== view.canvas![key]) canvasChanges[key] += 1;
      }
      previousResource = view.resource!;
      previousCanvas = view.canvas!;
    }

    expect.soft(resourceChanges).toEqual({});
    // onRetryNode 的依赖链包含 runNode，避免仅稳定外层回调却忽略运行入口变化。
    expect(canvasChanges).toEqual(expectedCanvasChanges);
  });

  it('稳定的编辑回调保留最新节点数据，切换或移除选中节点后使用有效身份', async () => {
    canvas.nodes = ['first', 'second'].map((id) => ({
      ...emptyNode(id),
      type: 'video',
      data: { ...emptyNode(id).data, mediaType: 'video' },
    }));
    await renderCanvas(2);
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[0]));
    const firstActions = view.canvas!;
    act(() => {
      view.canvas!.onNodesChange([
        { type: 'position', id: 'first', position: { x: 760, y: 420 }, dragging: true },
      ]);
    });
    act(() => view.canvas!.onNodeLabelChange!('first', '实时标题'));
    act(() => {
      firstActions.onModelChange({ modelAlias: 'fixture-video' });
      firstActions.onParametersChange!({ duration: 8 });
      firstActions.onPromptDocumentChange!({
        version: 1,
        blocks: [{ type: 'text', text: 'Latest prompt.' }],
      });
      firstActions.onPromptSkillChange!('current-skill');
      firstActions.onGenerationCountChange!(3);
      firstActions.onVideoModeChange!('first_frame');
      firstActions.onCompletionActionChange!('fill_designated_image_node');
      firstActions.onCompletionTargetNodeIdChange!('image-target');
      firstActions.onInferenceStrengthChange('medium');
    });
    expect(view.canvas!.nodes[0]).toMatchObject({
      position: { x: 760, y: 420 },
      data: {
        label: '实时标题',
        modelAlias: 'fixture-video',
        parameters: { duration: 8 },
        prompt: 'Latest prompt.',
        promptSkillId: 'current-skill',
        generationCount: 3,
        videoMode: 'first_frame',
        completionAction: 'fill_designated_image_node',
        completionTargetNodeId: 'image-target',
        inferenceStrength: 'medium',
      },
    });
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[1]));
    expect(view.canvas!.onParametersChange).not.toBe(firstActions.onParametersChange);
    act(() => view.canvas!.onParametersChange!({ duration: 5 }));
    expect(view.canvas!.nodes[1].data.parameters).toEqual({ duration: 5 });
    expect(view.canvas!.nodes[0].data.parameters).toEqual({ duration: 8 });

    act(() => view.canvas!.onNodesChange([{ type: 'remove', id: 'second' }]));
    expect(view.canvas!.selectedNode).toBeNull();
    const remainingNodes = view.canvas!.nodes;
    act(() => view.canvas!.onParametersChange!({ duration: 99 }));
    expect(view.canvas!.nodes).toBe(remainingNodes);
    expect(() => view.canvas!.onConnectedResourceRename!(asset.id, '不存在的目标')).toThrow(
      '目标节点已不存在',
    );
  });

  it('资源回调在归档恢复后使用最新资产和画布中心，新增节点后更新默认落点', async () => {
    canvas.nodes = [
      {
        ...imageNode('source', 'image-model'),
        data: { label: '关联源', mediaType: 'image', mode: 'source', assetId: asset.id },
      },
      {
        ...emptyNode('target'),
        type: 'video',
        data: { ...emptyNode('target').data, mediaType: 'video', videoMode: 'first_frame' },
      },
    ];
    canvas.edges = [
      {
        id: 'source-target',
        sourceNodeId: 'source',
        targetNodeId: 'target',
        sourceHandle: 'output:image',
        targetHandle: 'input:firstFrame',
        order: 0,
      },
    ];
    const api = fetchMock.getMockImplementation()!;
    let currentAsset = asset;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/assets/' + asset.id + '/archive' && init?.method === 'POST') {
        currentAsset = { ...currentAsset, status: 'archived' };
        resourceAssets = [currentAsset];
        return json({ asset: currentAsset });
      }
      if (path === '/v1/assets/' + asset.id + '/restore' && init?.method === 'POST') {
        currentAsset = { ...currentAsset, name: '最新资源', status: 'ready', latestVersion: 2 };
        resourceAssets = [currentAsset];
        return json({ asset: currentAsset });
      }
      if (path === '/v1/assets/' + asset.id && init?.method === 'DELETE') {
        resourceAssets = [];
        return new Response(null, { status: 204 });
      }
      return api(input, init);
    });
    await renderCanvas(0);
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[1]));
    const previousRename = view.canvas!.onConnectedResourceRename;
    const actions = view.resource!;
    act(() => {
      actions.onQueryChange('资源');
      actions.onFilterChange('image');
      actions.onToggleArchived();
      actions.onArchiveAsset(actions.assets[0]);
    });
    await waitFor(() => expect(view.resource!.assets[0]?.status).toBe('archived'));
    expect(view.resource).toMatchObject({
      query: '资源',
      activeFilter: 'image',
      showArchived: true,
    });
    act(() => {
      actions.onToggleArchived();
      actions.onArchiveAsset(view.resource!.assets[0]);
    });
    await waitFor(() => expect(view.resource!.assets[0]?.name).toBe('最新资源'));
    expect(view.resource!.showArchived).toBe(false);
    expect(view.canvas!.onConnectedResourceRename).not.toBe(previousRename);
    act(() => view.canvas!.onConnectedResourceRename!(asset.id, '最新引用'));
    expect(view.canvas!.nodes[1].data.resourceRefs).toEqual([
      expect.objectContaining({ assetId: asset.id, name: '最新引用', assetVersion: 2 }),
    ]);
    act(() => actions.onAddAsset(view.resource!.assets[0]));
    expect(view.canvas!.nodes.at(-1)).toMatchObject({
      position: { x: 540, y: 80 },
      data: { label: '最新资源', assetId: asset.id },
    });
    expect(view.resource!.onAddAsset).not.toBe(actions.onAddAsset);
    act(() => view.resource!.onAddAsset(view.resource!.assets[0]));
    expect(view.canvas!.nodes.at(-1)!.position).toEqual({ x: 80, y: 290 });
    const addAtCenter = view.resource!.onAddAsset;
    act(() => view.canvas!.onCanvasCenterChange!({ x: 900, y: 600 }));
    act(() => addAtCenter(view.resource!.assets[0]));
    expect(view.canvas!.nodes.at(-1)!.position).toEqual({ x: 900, y: 600 });
    await act(async () => actions.onDeleteAsset!(view.resource!.assets[0]));
    await waitFor(() => expect(view.resource!.assets).toHaveLength(0));
  });

  it('左栏删除失败不归档，不移除文件或节点，允许用户重新确认', async () => {
    const api = fetchMock.getMockImplementation()!;
    const writes: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (
        path.startsWith('/v1/assets/' + asset.id) &&
        ['POST', 'DELETE'].includes(init?.method ?? '')
      ) {
        writes.push(`${init?.method} ${path}`);
        return json({ error: 'synthetic failure' }, 503);
      }
      return api(input, init);
    });
    await renderCanvas();
    const before = view.canvas!.nodes;
    const target = view.resource!.assets[0]!;
    await act(async () => {
      await expect(view.resource!.onDeleteAsset!(target)).rejects.toThrow('资源永久删除失败');
    });
    expect(writes).toEqual(['DELETE /v1/assets/' + target.id]);
    expect(view.resource!.assets).toContainEqual(target);
    expect(view.canvas!.nodes).toEqual(before);
    expect(await screen.findByText('资源永久删除失败，已保留画布节点')).toBeVisible();
  });

  it('超过 512 MB 在读取文件和发起上传前提示用户', async () => {
    await renderCanvas();
    const file = new File(['synthetic'], 'large.png', { type: 'image/png' });
    const readFile = vi.fn();
    Object.defineProperty(file, 'size', { value: 512 * 1024 * 1024 + 1 });
    Object.defineProperty(file, 'arrayBuffer', { value: readFile });
    act(() => view.resource!.onFilesSelected([file]));
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(await screen.findByText(/超过单文件 512 MB 上传上限/)).toBeVisible();
    expect(readFile).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/uploads/'))).toBe(false);
  });

  it('画布右上角只保留三合一胶囊（积分、Agent 和账户），移除复合工具按钮，设置、导出、运行位于账户悬浮菜单', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    const topbarActions = document.querySelector('.topbar-actions') as HTMLElement;
    const rightCluster = topbarActions.querySelector('.topbar-right-cluster') as HTMLElement;
    expect(rightCluster).toBeInTheDocument();
    expect(topbarActions.children).toHaveLength(1);
    expect(
      within(topbarActions).queryByRole('button', { name: '画布编辑工具' }),
    ).not.toBeInTheDocument();
    const accountTrigger = within(rightCluster).getByRole('button', { name: '账户菜单' });
    const onboardingTrigger = within(rightCluster).getByRole('button', { name: '新手引导' });
    const agentTrigger = within(rightCluster).getByRole('button', { name: '连接 Agent' });

    expect(accountTrigger).toBeInTheDocument();
    expect(onboardingTrigger).toBeInTheDocument();
    expect(agentTrigger).toBeInTheDocument();
    expect(
      within(topbarActions).queryByRole('button', { name: '打开设置' }),
    ).not.toBeInTheDocument();
    expect(within(topbarActions).queryByRole('button', { name: '导出' })).not.toBeInTheDocument();
    expect(within(topbarActions).queryByRole('button', { name: '运行' })).not.toBeInTheDocument();

    // 悬停胶囊内任意位置（如 Agent 按钮）即可触发下拉菜单，无需仅悬停账户头像。
    await user.hover(agentTrigger);
    await waitFor(() => expect(screen.getByRole('menu', { name: '账户操作' })).toBeVisible());
    expect(screen.getByRole('menuitem', { name: '技能工作台' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /切换主题/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: /画布背景/ })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '设置' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '导出工作流 JSON' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '导出结果 ZIP' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '运行' })).toHaveAttribute('aria-disabled', 'true');
  });

  it.each([
    [410, 'upload_expired', '上传会话已过期'],
    [504, undefined, '上传超时'],
  ] as const)('上传初始化返回 %s 时提示可重试的中文原因', async (status, error, message) => {
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/v1/assets/uploads/init')
        ? json({ error }, status)
        : api(input, init),
    );
    await renderCanvas();
    const file = canvasUploadFile('retry.png');
    act(() => view.resource!.onFilesSelected([file]));
    expect(await screen.findByText(new RegExp(message))).toBeVisible();
    expect(view.resource!.uploadProgress.getState()).toBeNull();
  });

  it.each(['选择文件', '拖入文件'] as const)(
    '%s 回调持续同步上传状态、进度和新增资源来源节点',
    async (entry) => {
      const complete = pendingResponse();
      const { request, initBodies, completeBodies } = mockCanvasUpload(() => complete.promise);
      await renderCanvas();
      const revealBeforeUpload = view.canvas!.revealNodesRequest;
      const file = canvasUploadFile(uploadedAsset.name);
      const preventDefault = vi.fn();
      act(() => {
        if (entry === '选择文件') view.resource!.onFilesSelected([file]);
        else
          view.resource!.onDrop({
            preventDefault,
            dataTransfer: { files: [file] },
          } as unknown as DragEvent);
      });
      expect(view.resource!.uploadProgress.getState()).toMatchObject({ phase: 'preparing' });
      await waitFor(() => expect(request.send).toHaveBeenCalledTimes(1));
      const beforeProgress = view.canvas;
      act(() =>
        request.upload.onprogress!({
          lengthComputable: true,
          loaded: 1,
          total: 2,
        } as ProgressEvent),
      );
      expect(view.resource!.uploadProgress.getState()).toMatchObject({
        phase: 'transferring',
        percent: 50,
      });
      expect(view.canvas).toBe(beforeProgress);
      act(() => request.upload.onload!());
      expect(view.resource!.uploadProgress.getState()).toMatchObject({
        phase: 'confirming',
        percent: null,
        confirmed: 0,
      });
      expect(completeBodies).toHaveLength(0);
      await act(async () => request.onload!());
      expect(view.resource!.uploadProgress.getState()).toMatchObject({
        phase: 'confirming',
        confirmed: 0,
      });
      expect(initBodies).toEqual([expect.objectContaining({ name: file.name })]);
      expect(initBodies[0]).not.toHaveProperty('projectId');
      expect(completeBodies).toEqual([
        expect.objectContaining({
          uploadId: 'test-upload',
          projectId: project.id,
          name: file.name,
        }),
      ]);
      await act(async () => complete.resolve(completeCanvasUpload()));
      await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
      expect(view.resource!.assets.map((entry) => entry.id)).toEqual([uploadedAsset.id, asset.id]);
      expect(view.canvas!.nodes).toHaveLength(3);
      expect(view.canvas!.nodes[2]).toMatchObject({
        selected: false,
        data: { mode: 'source', assetId: uploadedAsset.id },
      });
      expect(view.canvas!.revealNodesRequest).toBe(revealBeforeUpload);
      expect(view.canvas!.selectedNode).toBeNull();
      expect(preventDefault).toHaveBeenCalledTimes(entry === '拖入文件' ? 1 : 0);
    },
  );

  it.each([201, 204])('项目上传协商后收到 %i 只传一次文件并只创建一个来源节点', async (status) => {
    const { request, initBodies, completeBodies } = mockCanvasUpload(
      completeCanvasUpload,
      undefined,
      true,
    );
    await renderCanvas();
    act(() => view.resource!.onFilesSelected([canvasUploadFile(uploadedAsset.name)]));
    await waitFor(() => expect(request.send).toHaveBeenCalledTimes(1));
    expect(request.open).toHaveBeenCalledWith(
      'PUT',
      expect.stringContaining(
        `/v1/assets/uploads/test-upload?complete=project&projectId=${project.id}`,
      ),
    );
    request.status = status;
    if (status === 201) {
      const receipt = { ...uploadedAsset, latestVersion: 1, sha256: initBodies[0]!.sha256 };
      request.responseText = JSON.stringify({ asset: receipt });
      resourceAssets = [uploadedAsset, ...resourceAssets];
    }
    await act(async () => request.onload!());
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(initBodies).toHaveLength(1);
    expect(request.send).toHaveBeenCalledTimes(1);
    expect(completeBodies).toEqual(
      status === 201
        ? []
        : [expect.objectContaining({ uploadId: 'test-upload', projectId: project.id })],
    );
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.nodes[2]?.data).toMatchObject({
      mode: 'source',
      assetId: uploadedAsset.id,
    });
  });

  it('画布拖入文件在落点只创建一个来源节点', async () => {
    const { request, initBodies, completeBodies } = mockCanvasUpload(completeCanvasUpload);
    request.send.mockImplementation(() => request.onload!());
    await renderCanvas();
    const revealBeforeUpload = view.canvas!.revealNodesRequest;
    const file = canvasUploadFile(uploadedAsset.name);
    const position = { x: 420, y: 260 };
    act(() => view.canvas!.onCanvasDrop([file], undefined, position));
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(initBodies).toHaveLength(1);
    expect(initBodies[0]).not.toHaveProperty('projectId');
    expect(completeBodies).toEqual([expect.objectContaining({ projectId: project.id })]);
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.groups).toEqual([]);
    expect(view.canvas!.nodes[2]).toMatchObject({
      position,
      selected: false,
      data: { mode: 'source', assetId: uploadedAsset.id },
    });
    expect(view.canvas!.revealNodesRequest).toBe(revealBeforeUpload);
    expect(view.canvas!.selectedNode).toBeNull();
  });

  it('编辑器上传返回资源并创建来源节点，保留正在编辑的节点选中状态', async () => {
    const { request, initBodies, completeBodies } = mockCanvasUpload(completeCanvasUpload);
    request.send.mockImplementation(() => request.onload!());
    await renderCanvas();
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[0]));
    const revealBeforeUpload = view.canvas!.revealNodesRequest;

    await act(async () => {
      const uploaded = await view.canvas!.onUploadResource!(canvasUploadFile(uploadedAsset.name));
      expect(uploaded.id).toBe(uploadedAsset.id);
    });

    expect(initBodies).toHaveLength(1);
    expect(initBodies[0]).not.toHaveProperty('projectId');
    expect(completeBodies).toEqual([expect.objectContaining({ projectId: project.id })]);
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.groups).toEqual([]);
    expect(view.canvas!.nodes[2]).toMatchObject({
      selected: false,
      data: { mode: 'source', assetId: uploadedAsset.id },
    });
    expect(view.canvas!.revealNodesRequest).toBe(revealBeforeUpload);
    expect(view.canvas!.selectedNode?.id).toBe('empty-one');
    expect(view.canvas!.nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
      'empty-one',
    ]);
  });

  it('批量上传的后续文件失败时保留已上传的资源及其来源节点', async () => {
    const failingFile = canvasUploadFile('failed.png');
    const complete = pendingResponse();
    const upload = mockCanvasUpload(() => complete.promise, failingFile.name);
    upload.request.send.mockImplementation(() => upload.request.onload!());
    await renderCanvas();
    const file = canvasUploadFile(uploadedAsset.name);
    act(() => view.resource!.onFilesSelected([file, failingFile]));
    await waitFor(() =>
      expect(view.resource!.uploadProgress.getState()).toMatchObject({
        phase: 'confirming',
        percent: null,
        confirmed: 0,
        failed: 1,
        total: 2,
      }),
    );
    await act(async () => complete.resolve(completeCanvasUpload()));
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(upload.initBodies.map((body) => body.name).sort()).toEqual([
      failingFile.name,
      file.name,
    ]);
    expect(upload.request.send).toHaveBeenCalledTimes(1);
    expect(upload.completeBodies).toHaveLength(1);
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.groups).toEqual([]);
    expect(view.canvas!.nodes[2]).toMatchObject({
      data: { mode: 'source', assetId: uploadedAsset.id },
    });
    await waitFor(() =>
      expect(view.resource!.assets.map((entry) => entry.id)).toEqual([uploadedAsset.id, asset.id]),
    );
  });

  it('完成请求返回无效资源时不计为已确认，也不添加节点', async () => {
    const { request } = mockCanvasUpload(() => json({ asset: { ...uploadedAsset, sizeBytes: 0 } }));
    request.send.mockImplementation(() => request.onload!());
    await renderCanvas();
    act(() => view.resource!.onFilesSelected([canvasUploadFile(uploadedAsset.name)]));
    expect(await screen.findByText(/上传响应异常/)).toBeVisible();
    expect(view.resource!.uploadProgress.getState()).toBeNull();
    expect(view.canvas!.nodes).toHaveLength(2);
    expect(view.resource!.assets.map(({ id }) => id)).toEqual([asset.id]);
  });

  it.each(['延迟读完', '读取失败'] as const)(
    '首个文件%s时第二个文件先完成，画布保留选择顺序',
    async (firstRead) => {
      let finishRead!: () => void;
      const read = new Promise<ArrayBuffer>((resolve, reject) => {
        finishRead = () => {
          if (firstRead === '读取失败') reject(new Error('合成读取失败'));
          else resolve(new Uint8Array([1, 2, 3]).buffer);
        };
      });
      const first = canvasUploadFile('first.png', () => read);
      const second = canvasUploadFile(uploadedAsset.name);
      const { requests, initBodies, completeBodies } = mockCanvasUpload((name) => {
        if (name === second.name) return completeCanvasUpload();
        const firstAsset = { ...uploadedAsset, id: 'first-upload', name };
        resourceAssets = [firstAsset, ...resourceAssets];
        return json({ asset: firstAsset });
      });
      await renderCanvas();
      act(() => view.resource!.onFilesSelected([first, second]));
      try {
        await waitFor(() => expect(requests[0]?.send).toHaveBeenCalledExactlyOnceWith(second));
        expect(initBodies.map(({ name }) => name)).toEqual([second.name]);
        await act(async () => requests[0].onload!());
        expect(completeBodies.map(({ name }) => name)).toEqual([second.name]);
        expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual([
          uploadedAsset.id,
        ]);
      } finally {
        await act(async () => finishRead());
      }
      if (firstRead === '延迟读完') {
        await waitFor(() => expect(requests[1]?.send).toHaveBeenCalledExactlyOnceWith(first));
        await act(async () => requests[1].onload!());
      }
      await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
      expect(initBodies.map(({ name }) => name)).toEqual(
        firstRead === '读取失败' ? [second.name] : [second.name, first.name],
      );
      expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual(
        firstRead === '读取失败' ? [uploadedAsset.id] : ['first-upload', uploadedAsset.id],
      );
    },
  );

  it('本地优先项目只发一次图片请求，收到固定版本后可用，无需先读文件或发起会话', async () => {
    const { request, requests, initBodies, completeBodies } =
      mockCanvasUpload(completeCanvasUpload);
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/canvas') && !init?.method
        ? json({ canvas, imageUploadMode: 'project-multipart' })
        : api(input, init),
    );
    await renderCanvas();
    const read = vi.fn(async () => new ArrayBuffer(3));
    const file = canvasUploadFile('先用图片.png', read);
    const position = { x: 750, y: 300 };
    act(() => view.canvas!.onCanvasDrop([file], undefined, position));
    expect(view.canvas!.pendingUploads).toMatchObject([{ file, position }]);
    expect(view.canvas!.nodes).toHaveLength(2);
    await waitFor(() => expect(request.send).toHaveBeenCalledOnce());
    expect(read).not.toHaveBeenCalled();
    expect(request.open).toHaveBeenCalledWith(
      'POST',
      expect.stringMatching(/\/v1\/assets\/uploads\/project\/modal-project$/),
    );
    expect((request.send.mock.calls[0][0] as FormData).get('file')).toBe(file);
    expect(request.setRequestHeader).not.toHaveBeenCalled();
    act(() =>
      request.upload.onprogress!({ lengthComputable: true, loaded: 1, total: 1 } as ProgressEvent),
    );
    expect(view.resource!.uploadProgress.getState()).toMatchObject({
      phase: 'confirming',
      percent: null,
      confirmed: 0,
    });
    request.status = 201;
    request.responseText = JSON.stringify({
      asset: {
        ...uploadedAsset,
        name: file.name,
        sizeBytes: file.size,
        latestVersion: 1,
        contentUrl: '/v1/assets/uploaded-asset/content',
      },
    });
    await act(async () => request.onload!());
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(requests).toHaveLength(1);
    expect(initBodies).toHaveLength(0);
    expect(completeBodies).toHaveLength(0);
    expect(view.canvas!.pendingUploads).toEqual([]);
    expect(view.canvas!.nodes[2]).toMatchObject({
      position,
      data: {
        label: file.name,
        assetId: uploadedAsset.id,
        contentUrl: '/v1/assets/uploaded-asset/versions/1/content',
      },
    });
  });

  it('单次上传空间不足时移除临时预览，保留画布，不重发', async () => {
    const { request, requests, initBodies } = mockCanvasUpload(completeCanvasUpload);
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/canvas') && !init?.method
        ? json({ canvas, imageUploadMode: 'project-multipart' })
        : api(input, init),
    );
    await renderCanvas();
    act(() => view.resource!.onFilesSelected([canvasUploadFile('失败.png')]));
    await waitFor(() => expect(request.send).toHaveBeenCalledOnce());
    request.status = 507;
    request.responseText = JSON.stringify({ code: 'upload_storage_full' });
    await act(async () => request.onload!());
    expect(await screen.findByText(/服务器上传空间不足/)).toBeVisible();
    expect(view.canvas!.pendingUploads).toEqual([]);
    expect(view.canvas!.nodes).toHaveLength(2);
    expect(requests).toHaveLength(1);
    expect(initBodies).toHaveLength(0);
  });

  it('批量上传逐张刷新资源库和画布，来源节点保持选择顺序并可一次撤销', async () => {
    const files = ['first.png', 'second.png', 'third.png'].map((name) => canvasUploadFile(name));
    const uploaded = files.map((file, index) => ({
      ...uploadedAsset,
      id: `upload-${index}`,
      name: file.name,
    }));
    const completions = new Map(files.map((file) => [file.name, pendingResponse()]));
    const { requests, initBodies, completeBodies } = mockCanvasUpload(
      (name) => completions.get(name)!.promise,
    );
    const sent = (index: number) =>
      requests.find((request) => request.send.mock.calls[0]?.[0] === files[index]);
    const complete = async (index: number) => {
      await act(async () => sent(index)!.onload!());
      await waitFor(() =>
        expect(completeBodies).toContainEqual(expect.objectContaining({ name: files[index].name })),
      );
      await act(async () => {
        const ready = uploaded[index];
        resourceAssets = [ready, ...resourceAssets];
        completions.get(ready.name)!.resolve(json({ asset: ready }));
      });
    };

    await renderCanvas();
    const position = { x: 700, y: 500 };
    act(() => view.canvas!.onCanvasDrop(files, undefined, position));
    await waitFor(() => expect([sent(0), sent(1)].every(Boolean)).toBe(true));
    expect(initBodies).toHaveLength(2);
    expect(sent(2)).toBeUndefined();
    await complete(1);
    await waitFor(() =>
      expect(view.resource!.assets.some((item) => item.id === uploaded[1].id)).toBe(true),
    );
    expect(view.resource!.uploadProgress.getState()).toMatchObject({
      phase: 'transferring',
      percent: 33,
      confirmed: 1,
      total: 3,
    });
    expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual([uploaded[1].id]);
    expect(view.canvas!.pendingUploads?.map((item) => item.file)).toEqual([files[0], files[2]]);
    const secondPosition = view.canvas!.nodes[2].position;

    await waitFor(() => expect(sent(2)).toBeDefined());
    await complete(2);
    expect(view.resource!.uploadProgress.getState()).toMatchObject({
      phase: 'transferring',
      percent: 66,
      confirmed: 2,
      total: 3,
    });
    expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual([
      uploaded[1].id,
      uploaded[2].id,
    ]);
    expect(view.canvas!.pendingUploads?.map((item) => item.file)).toEqual([files[0]]);
    await complete(0);
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    const added = view.canvas!.nodes.slice(2);
    expect(added.map((node) => node.data.assetId)).toEqual(uploaded.map((item) => item.id));
    expect(added[0].position).toEqual(position);
    expect(added[1].position).toEqual(secondPosition);
    expect(view.canvas!.pendingUploads).toEqual([]);
    expect(new Set(added.map((node) => JSON.stringify(node.position))).size).toBe(3);
    expect(view.canvas!.groups).toHaveLength(1);
    expect(view.canvas!.groups![0].nodeIds).toEqual(added.map((node) => node.id));
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes).toHaveLength(2);
    expect(view.canvas!.groups).toHaveLength(0);
  });

  it('手动使用批量中已完成的资源后，批次结束不重复添加来源节点', async () => {
    const laterAsset = { ...uploadedAsset, id: 'later-upload', name: 'later.png' };
    const files = [uploadedAsset, laterAsset].map(({ name }) => canvasUploadFile(name));
    const pending = pendingResponse();
    const { requests } = mockCanvasUpload((name) =>
      name === laterAsset.name ? pending.promise : completeCanvasUpload(),
    );
    await renderCanvas();
    act(() => view.resource!.onFilesSelected(files));
    await waitFor(() => expect(requests).toHaveLength(2));
    await act(async () => {
      for (const request of requests) request.onload!();
    });
    await waitFor(() => expect(view.resource!.assets[0]?.id).toBe(uploadedAsset.id));
    act(() => view.resource!.onAddAsset(view.resource!.assets[0]));

    await act(async () => {
      resourceAssets = [laterAsset, ...resourceAssets];
      pending.resolve(json({ asset: laterAsset }));
    });
    await waitFor(() => expect(view.resource!.uploadProgress.getState()).toBeNull());
    expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual([
      uploadedAsset.id,
      laterAsset.id,
    ]);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.slice(2).map((node) => node.data.assetId)).toEqual([
      uploadedAsset.id,
    ]);
  });

  it('菜单切换遇上传可留下继续，确认离开才中止传输', async () => {
    const { request } = mockCanvasUpload(completeCanvasUpload);
    await renderCanvas();
    act(() => view.resource!.onFilesSelected([canvasUploadFile('pending.png')]));
    await waitFor(() => expect(request.send).toHaveBeenCalledOnce());
    const ask = async () => {
      fireEvent.click(screen.getByRole('button', { name: '打开项目集合' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: /第二个项目/ }));
      return within(await screen.findByRole('dialog', { name: '还有文件正在上传' }));
    };
    const first = await ask();
    fireEvent.click(first.getByRole('button', { name: '留下继续上传' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(request.abort).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/projects/' + project.id);
    const second = await ask();
    fireEvent.click(second.getByRole('button', { name: '中止上传并离开' }));
    await waitFor(() => expect(request.abort).toHaveBeenCalledOnce());
    expect(window.location.pathname).toBe('/projects/' + secondProject.id);
    expect(request.send).toHaveBeenCalledOnce();
  });

  it.each(['切换项目', '退出账号'] as const)('%s 取消批量上传及尚未开始的文件', async (entry) => {
    const files = ['first.png', 'second.png', 'queued.png'].map((name) => canvasUploadFile(name));
    const { requests, initBodies, completeBodies } = mockCanvasUpload(completeCanvasUpload);
    await renderCanvas();
    act(() => view.resource!.onFilesSelected(files));
    await waitFor(() => expect(requests).toHaveLength(2));

    act(() => {
      if (entry === '退出账号') auth.clearAuthSession();
      else {
        canvas = { revision: 1, nodes: [emptyNode('second-project-node')], edges: [] };
        window.history.pushState(null, '', `/projects/${secondProject.id}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    });

    await waitFor(() => {
      for (const request of requests) expect(request.abort).toHaveBeenCalledOnce();
    });
    expect(initBodies).toHaveLength(2);
    expect(completeBodies).toHaveLength(0);
    if (entry === '切换项目') {
      await waitFor(() =>
        expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['second-project-node']),
      );
      expect(view.resource!.uploadProgress.getState()).toBeNull();
      expect(view.canvas!.pendingUploads).toEqual([]);
    }
  });

  it('切换项目后正在读取的文件不会迟发上传初始化', async () => {
    const { initBodies, requests } = mockCanvasUpload(completeCanvasUpload);
    let finishRead!: (value: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((resolve) => {
      finishRead = resolve;
    });
    const read = vi.fn(() => pending);
    await renderCanvas();
    act(() => view.resource!.onFilesSelected([canvasUploadFile('reading.png', read)]));
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    act(() => {
      canvas = { revision: 1, nodes: [emptyNode('second-project-node')], edges: [] };
      window.history.pushState(null, '', `/projects/${secondProject.id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(view.canvas!.nodes[0].id).toBe('second-project-node'));
    await act(async () => finishRead(new Uint8Array([1, 2, 3]).buffer));
    expect(initBodies).toHaveLength(0);
    expect(requests).toHaveLength(0);
    expect(view.resource!.uploadProgress.getState()).toBeNull();
  });

  it('鉴权身份变化重建资源状态，退出后卸载资源库', async () => {
    await renderCanvas();
    const previous = view.resource!;
    act(() => previous.onQueryChange('旧账户搜索'));
    resourceAssets = [{ ...asset, id: 'new-account-asset', name: '新账户资源' }];
    act(() =>
      auth.persistAuthSession({ ...session, user: { ...session.user, id: 'new-account' } }),
    );
    await waitFor(() => expect(view.resource!.assets[0]?.id).toBe('new-account-asset'));
    expect(view.resource!.query).toBe('');
    expect(view.resource!.onAddAsset).not.toBe(previous.onAddAsset);
    act(() => auth.clearAuthSession());
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '测试资源库' })).not.toBeInTheDocument(),
    );
  });

  it('默认紧凑且工作区不保留折叠侧栏列，显式切换仍由偏好状态控制', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    const workspace = screen.getByRole('region', { name: '测试资源库' }).parentElement!;
    expect(workspace).toHaveClass('workspace');
    expect(workspace).not.toHaveClass('resource-panel-collapsed');
    expect(view.resource!.collapsed).toBe(true);
    await user.click(screen.getByRole('button', { name: '切换测试资源栏' }));
    expect(view.resource!.collapsed).toBe(false);
    expect(useWorkspacePreferences.getState().isResourcePanelCollapsed).toBe(false);
    expect(window.localStorage.getItem(RESOURCE_PANEL_DRAWER_VERSION_KEY)).toBe('2');
    await user.click(screen.getByRole('button', { name: '切换测试资源栏' }));
    expect(view.resource!.collapsed).toBe(true);
    expect(workspace).not.toHaveClass('resource-panel-collapsed');
  });

  it('重命名弹窗的开关传回资源抽屉，取消后解锁且没有资源写入', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    expect(view.resource!.isRenameDialogOpen).toBe(false);
    await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
    const dialog = await screen.findByRole('dialog', { name: '重命名资源' });
    expect(view.resource!.isRenameDialogOpen).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: /^取\s*消$/ }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(view.resource!.isRenameDialogOpen).toBe(false);
    expect(view.resource!.collapsed).toBe(true);
    expect(renameRequests()).toHaveLength(0);
  });
});

describe('App 组件库迁移', () => {
  it('A 未结束时 B 可提交，重渲染前后连点 A 都只创建一次运行', async () => {
    canvas.nodes = [imageNode('a', 'image-model'), imageNode('b', 'image-model')];
    const pending = pendingNodeRuns(['a', 'b']);
    await renderCanvas(2);
    const [a, b] = view.canvas!.nodes;
    act(() => {
      view.canvas!.onNodeSelect(a);
      view.canvas!.onRunNode(a);
      view.canvas!.onRunNode(a);
      view.canvas!.onRunNode(a, 'newNode');
    });
    expect(view.canvas!.nodeRunControlStore?.getSnapshot(a.id)).toMatchObject({
      submitting: true,
      stoppable: true,
    });
    await waitFor(() => expect(pending.posts).toEqual(['a']));
    const entries = readOperationLogs(session.user.id);
    const attempts = entries.filter(
      (entry) => entry.action === '用户触发生成' && entry.nodeId === 'a',
    );
    const requests = entries.filter(
      (entry) => entry.action === '请求已发出' && entry.path === '/v1/nodes/a/runs',
    );
    expect(attempts).toHaveLength(2);
    expect(requests).toHaveLength(1);
    expect(attempts.some((entry) => entry.operationId === requests[0]?.operationId)).toBe(true);
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
    expect(await accountMenuAction('停止')).toBeEnabled();
    await userEvent.keyboard('{Escape}');
    act(() => view.canvas!.onNodeSelect(b));
    const runAction = await accountMenuAction('运行');
    expect(runAction).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(runAction);
    act(() => {
      view.canvas!.onRunNode(a);
      view.canvas!.onRunNode(b);
    });
    await waitFor(() => expect(pending.posts).toEqual(['a', 'b']));
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a', 'b']));
    await act(async () =>
      pending.polls.get('b')!.resolve(
        json({
          run: { ...pending.runs.get('b'), status: 'succeeded', progress: 100 },
        }),
      ),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds).toEqual(new Set(['a'])));
    await act(async () =>
      pending.polls.get('a')!.resolve(
        json({
          run: { ...pending.runs.get('a'), status: 'succeeded', progress: 100 },
        }),
      ),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    expect(pending.posts).toEqual(['a', 'b']);
    expect(playCompletionSound.mock.calls).toEqual([
      [pending.runs.get('b')!.id],
      [pending.runs.get('a')!.id],
    ]);
  });

  it('A 运行中打开命令面板，切换到 B 后显示运行，关闭面板不提交或停止任务', async () => {
    canvas.nodes = [imageNode('a', 'image-model'), imageNode('b', 'image-model')];
    const pending = pendingNodeRuns(['a', 'b']);
    await renderCanvas(2);
    const [a, b] = view.canvas!.nodes;
    act(() => {
      view.canvas!.onNodeSelect(a);
      view.canvas!.onRunNode(a);
    });
    await waitFor(() => expect(pending.posts).toEqual(['a']));
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = screen.getByRole('dialog');
    const commands = within(palette);
    expect(commands.getByRole('option', { name: /停止「图片生成节点」/ })).toBeEnabled();
    expect(
      commands.queryByRole('option', { name: /运行「图片生成节点」/ }),
    ).not.toBeInTheDocument();
    act(() => view.canvas!.onNodeSelect(b));
    expect(commands.getByRole('option', { name: /运行「图片生成节点」/ })).toBeEnabled();
    fireEvent.keyDown(palette, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(pending.posts).toEqual(['a']);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/cancel'))).toBe(false);
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
    await act(async () =>
      pending.polls
        .get('a')!
        .resolve(json({ run: { ...pending.runs.get('a'), status: 'succeeded', progress: 100 } })),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
  });

  it('命令面板打开时才构造命令，重新打开可搜索并选中更新后的节点', async () => {
    const renderPalette = vi.spyOn(commandPalette, 'CommandPalette');
    await renderCanvas();
    expect(renderPalette).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: '命令面板' });
    const search = within(dialog).getByRole('searchbox');
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: 'empty-one' } });
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: /empty-one/ })).toBeVisible(),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '清空搜索' }));
    expect(search).toHaveValue('');
    fireEvent.change(search, { target: { value: 'empty-one' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭命令面板' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());

    const node = view.canvas!.nodes.find((item) => item.id === 'empty-one')!;
    act(() =>
      view.canvas!.onNodesChange([
        {
          type: 'replace',
          id: node.id,
          item: { ...node, data: { ...node.data, label: '更新节点' } },
        },
      ]),
    );
    expect(renderPalette.mock.lastCall?.[0]).toMatchObject({ open: false, commands: [] });

    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    const reopened = within(await screen.findByRole('dialog', { name: '命令面板' }));
    const reopenedSearch = reopened.getByRole('searchbox');
    await waitFor(() => expect(reopenedSearch).toHaveFocus());
    expect(reopenedSearch).toHaveValue('');
    expect(reopened.queryByRole('option', { name: /empty-one/ })).not.toBeInTheDocument();
    fireEvent.change(reopenedSearch, { target: { value: '更新节点' } });
    const option = reopened.getByRole('option', { name: /更新节点/ });
    expect(reopenedSearch).toHaveAttribute('aria-activedescendant', option.id);
    fireEvent.keyDown(reopenedSearch, { key: 'Enter' });
    await waitFor(() => expect(view.canvas!.selectedNode?.id).toBe(node.id));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull());
  });

  it.each(['queued', 'preparing', 'running', 'processing', 'cancel_requested'] as const)(
    '恢复 %s 任务后显示停止入口，直接回调和重试不能重复提交且不阻断其它节点',
    async (status) => {
      canvas.nodes = [imageNode('a', 'image-model'), imageNode('b', 'image-model')];
      projectRuns = [runRecord({ id: 'restored-a', targetNodeId: 'a', status })];
      const pending = pendingNodeRuns(['b']);
      await renderCanvas(1);
      const [a, b] = view.canvas!.nodes;
      expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
      act(() => {
        view.canvas!.onNodeSelect(a);
        view.canvas!.onRunNode(a);
        view.canvas!.onRunNode(a, 'newNode');
      });
      await act(async () => {
        await view.canvas!.onRetryNode(a.id);
      });
      const stop = await accountMenuAction(status === 'cancel_requested' ? '停止中' : '停止');
      if (status === 'cancel_requested') expect(stop).toHaveAttribute('aria-disabled', 'true');
      else expect(stop).not.toHaveAttribute('aria-disabled', 'true');
      await userEvent.keyboard('{Escape}');
      act(() => view.canvas!.onNodeSelect(b));
      expect(await accountMenuAction('运行')).not.toHaveAttribute('aria-disabled', 'true');
      await userEvent.keyboard('{Escape}');
      act(() => view.canvas!.onRunNode(b));
      await waitFor(() => expect(pending.posts).toEqual(['b']));
      const creates = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(creates).toHaveLength(1);
      await act(async () =>
        pending.polls.get('b')!.resolve(
          json({
            run: { ...pending.runs.get('b'), status: 'succeeded', progress: 100 },
          }),
        ),
      );
      await waitFor(() => expect(view.canvas!.busyNodeIds).toEqual(new Set(['a'])));
    },
  );

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    '旧 %s Run 不算忙碌，新的 POST pending 期间同步阻断 A 连点但不阻断 B',
    async (status) => {
      canvas.nodes = [imageNode('a', 'image-model'), imageNode('b', 'image-model')];
      projectRuns = [
        runRecord({
          id: 'old-a',
          targetNodeId: 'a',
          status,
          createdAt: '2026-09-24T00:00:00.000Z',
          updatedAt: '2026-09-24T00:01:00.000Z',
        }),
      ];
      const pending = pendingNodeRuns(['a', 'b'], true);
      await renderCanvas(2);
      await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe(status));
      expect(view.canvas!.busyNodeIds?.size).toBe(0);
      const [a, b] = view.canvas!.nodes;
      act(() => {
        view.canvas!.onNodeSelect(a);
        view.canvas!.onRunNode(a);
        view.canvas!.onRunNode(a);
        view.canvas!.onRunNode(a, 'newNode');
      });
      await waitFor(() => expect(pending.posts).toEqual(['a']));
      expect(view.canvas!.nodes[0].data.runStatus).toBe(status);
      expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
      expect(await accountMenuAction('停止')).not.toHaveAttribute('aria-disabled', 'true');
      await userEvent.keyboard('{Escape}');
      act(() => {
        view.canvas!.onRunNode(a);
        view.canvas!.onNodeSelect(b);
        view.canvas!.onRunNode(b);
      });
      await act(async () => view.canvas!.onRetryNode(a.id));
      await waitFor(() => expect(pending.posts).toEqual(['a', 'b']));
      expect(view.canvas!.nodes).toHaveLength(2);
      await act(async () => {
        pending.creates.get('b')!.resolve(json({ run: pending.runs.get('b') }, 202));
        pending.polls
          .get('b')!
          .resolve(json({ run: { ...pending.runs.get('b'), status: 'succeeded', progress: 100 } }));
      });
      await waitFor(() => expect(view.canvas!.busyNodeIds).toEqual(new Set(['a'])));
      await act(async () =>
        pending.creates.get('a')!.resolve(json({ run: pending.runs.get('a') }, 202)),
      );
      await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe('running'));
      act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
      expect(pending.posts).toEqual(['a', 'b']);
      await act(async () =>
        pending.polls
          .get('a')!
          .resolve(json({ run: { ...pending.runs.get('a'), status: 'succeeded', progress: 100 } })),
      );
      await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    },
  );

  it.each(['queued', 'preparing', 'running', 'processing', 'cancel_requested'] as const)(
    '%s 节点不能单删、替换身份或经底层 remove 删除，批量键盘删除仅移除普通节点',
    async (status) => {
      canvas.nodes = [emptyNode('active'), emptyNode('ordinary')];
      projectRuns = [runRecord({ id: 'delete-protected', targetNodeId: 'active', status })];
      await renderCanvas(1);
      const active = view.canvas!.nodes[0];
      await act(async () => view.canvas!.onDeleteNode?.('active'));
      expect(view.canvas!.nodes).toHaveLength(2);
      act(() => view.canvas!.onNodesChange([{ type: 'remove', id: 'active' }]));
      expect(view.canvas!.nodes).toHaveLength(2);
      act(() =>
        view.canvas!.onNodesChange([
          { type: 'replace', id: 'active', item: { ...active, id: 'replacement' } },
        ]),
      );
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['active', 'ordinary']);
      await act(async () =>
        view.canvas!.onNodesChange([
          { type: 'select', id: 'active', selected: true },
          { type: 'select', id: 'ordinary', selected: true },
        ]),
      );
      await waitFor(() =>
        expect(view.canvas!.nodes.filter((node) => node.selected).map((node) => node.id)).toEqual([
          'active',
          'ordinary',
        ]),
      );
      fireEvent.keyDown(window, { key: 'Delete' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['active']));
      fireEvent.keyDown(window, { key: 'Backspace' });
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['active']);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    },
  );

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    '%s 终态节点恢复正常删除',
    async (status) => {
      canvas.nodes = [emptyNode('finished'), emptyNode('ordinary')];
      projectRuns = [runRecord({ id: 'delete-finished', targetNodeId: 'finished', status })];
      await renderCanvas();
      await act(async () => view.canvas!.onDeleteNode?.('finished'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['ordinary']));
    },
  );

  it('删除已生成图片节点直接移除且不弹确认弹窗，保留已存储素材并支持撤销', async () => {
    const retainedAsset = { ...asset, id: 'retained-image', name: '保留的角色参考图' };
    const disposableAsset = { ...asset, id: 'disposable-image', name: '待删生成图' };
    const baseNode = imageNode('finished-image', 'image-model');
    const generatedNode = {
      ...baseNode,
      data: {
        ...baseNode.data,
        resultAsset: {
          assetId: retainedAsset.id,
          version: 1,
          contentUrl: retainedAsset.contentUrl,
          mimeType: retainedAsset.mimeType,
        },
      },
    };
    const disposableNode = {
      ...imageNode('disposable-node', 'image-model'),
      data: {
        ...baseNode.data,
        label: '可删图',
        resultAsset: {
          assetId: disposableAsset.id,
          version: 1,
          contentUrl: disposableAsset.contentUrl,
          mimeType: disposableAsset.mimeType,
        },
      },
    };
    canvas = { revision: 1, nodes: [generatedNode, disposableNode], edges: [] };
    resourceAssets = [retainedAsset, disposableAsset];
    await renderCanvas(0);

    await act(async () => view.canvas!.onDeleteNode?.(disposableNode.id));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual([generatedNode.id]),
    );
    expect(view.resource!.assets.map((entry) => entry.id)).toEqual([
      retainedAsset.id,
      disposableAsset.id,
    ]);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/assets/batch-delete')),
    ).toBe(false);

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual([
        generatedNode.id,
        disposableNode.id,
      ]),
    );
  });

  it('删除独占生成节点保留资源 21 天不触发批量删除，支持撤销并提示可从素材库找回', async () => {
    const disposableAsset = {
      ...asset,
      id: 'exclusive-node-result',
      name: '独占生成图',
      metadata: { generated: true },
    };
    const disposableNode = {
      ...imageNode('exclusive-node', 'image-model'),
      data: {
        ...imageNode('exclusive-node', 'image-model').data,
        resultAsset: {
          assetId: disposableAsset.id,
          version: 1,
          contentUrl: disposableAsset.contentUrl,
          mimeType: disposableAsset.mimeType,
        },
      },
    };
    canvas = { revision: 1, nodes: [disposableNode], edges: [] };
    resourceAssets = [disposableAsset];
    await renderCanvas(0);

    await act(async () => view.canvas!.onDeleteNode?.(disposableNode.id));
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/assets/batch-delete')),
    ).toBe(false);
    expect(view.resource!.assets.map((entry) => entry.id)).toEqual([disposableAsset.id]);

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual([disposableNode.id]),
    );
  });

  it('离开项目中止未完成的跨项目引用核对，不继续清理文件', async () => {
    canvas.nodes = [
      {
        id: 'source',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: '上传图', mediaType: 'image', mode: 'source', assetId: asset.id },
      },
    ];
    const api = fetchMock.getMockImplementation()!;
    const check = pendingResponse();
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).endsWith('/' + secondProject.id + '/canvas')) {
        signal = init?.signal;
        return check.promise;
      }
      return api(input, init);
    });
    const app = await renderCanvas(0);
    act(() => {
      void view.canvas!.onDeleteNode?.('source');
    });
    await waitFor(() => expect(signal?.aborted).toBe(false));
    app.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => check.resolve(json({ canvas: { revision: 1, nodes: [], edges: [] } })));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/assets/batch-delete'))).toBe(
      false,
    );
  });

  it('删除独占用户上传节点会以 uploadsOnly 清理资源库和本地文件，并阻止撤销复活失效节点', async () => {
    const uploadedAsset = { ...asset, id: 'exclusive-upload-source', name: '用户上传图.png' };
    const uploadNode: CanvasDocument['nodes'][number] = {
      id: 'exclusive-upload-node',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: '上传图',
        mediaType: 'image',
        mode: 'source',
        assetId: uploadedAsset.id,
      },
    };
    canvas = { revision: 1, nodes: [uploadNode], edges: [] };
    resourceAssets = [uploadedAsset];
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost:3000',
      );
      if (url.pathname === `/v1/projects/${secondProject.id}/canvas` && !init?.method)
        return Promise.resolve(json({ canvas: { revision: 1, nodes: [], edges: [] } }));
      return api(input, init);
    });
    await renderCanvas(0);

    await act(async () => view.canvas!.onDeleteNode?.(uploadNode.id));
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    await waitFor(() => expect(view.resource!.assets).toEqual([]));
    const batchDelete = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/v1/assets/batch-delete'),
    );
    expect(batchDelete).toBeDefined();
    expect(JSON.parse(String(batchDelete?.[1]?.body))).toEqual({
      assetIds: [uploadedAsset.id],
      uploadsOnly: true,
    });

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(view.canvas!.nodes).toHaveLength(0);
  });

  it('可从左侧素材库按钮打开素材库并找回删除节点后保留的生成资源', async () => {
    const removedGeneratedAsset: Asset = {
      ...asset,
      id: 'recoverable-gen-asset',
      name: '可找回生成图.png',
      metadata: { generated: true },
    };
    canvas = { revision: 1, nodes: [emptyNode('existing-node')], edges: [] };
    resourceAssets = [removedGeneratedAsset];
    await renderCanvas(1);

    const openBtn = await screen.findByRole('button', { name: '素材库' });
    fireEvent.click(openBtn);
    const dialog = await screen.findByRole('dialog');
    const restoreBtn = await within(dialog).findByRole('button', {
      name: '找回至画布 可找回生成图.png',
    });
    fireEvent.click(restoreBtn);
    await waitFor(() =>
      expect(view.canvas!.nodes.some((n) => n.data.assetId === removedGeneratedAsset.id)).toBe(
        true,
      ),
    );
  });

  it('多选删除直接移除节点且不弹确认弹窗，保留已存储素材并支持撤销', async () => {
    const disposableAsset = { ...asset, id: 'batch-disposable-image' };
    const sharedAsset = { ...asset, id: 'batch-shared-image' };
    const sourceNode = (id: string, assetId: string): CanvasDocument['nodes'][number] => ({
      id,
      type: 'image',
      position: { x: 100, y: 100 },
      data: { label: id, mediaType: 'image', mode: 'source', assetId },
    });
    canvas = {
      revision: 1,
      nodes: [
        sourceNode('disposable-first', disposableAsset.id),
        sourceNode('disposable-second', disposableAsset.id),
        sourceNode('shared-target', sharedAsset.id),
        sourceNode('retained-reference', sharedAsset.id),
      ],
      edges: [],
    };
    resourceAssets = [disposableAsset, sharedAsset];
    await renderCanvas(0);
    act(() =>
      view.canvas!.onNodesChange(
        ['disposable-first', 'disposable-second', 'shared-target'].map((id) => ({
          type: 'select',
          id,
          selected: true,
        })),
      ),
    );
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['retained-reference']),
    );
    expect(view.resource!.assets.map((entry) => entry.id)).toEqual([
      disposableAsset.id,
      sharedAsset.id,
    ]);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/assets/batch-delete')),
    ).toBe(false);

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(4));
  });

  it('删除已连接的资源节点时同步清理下游图片节点的连线、resourceRefs 与 mention，并保留独立引用及支持撤销', async () => {
    const connectedAsset: Asset = {
      ...asset,
      id: 'connected-ref-asset',
      name: '连接角色图.png',
      latestVersion: 2,
    };
    const manualAsset: Asset = {
      ...asset,
      id: 'manual-ref-asset',
      name: '独立上传图.png',
      latestVersion: 4,
    };
    const sourceNode: CanvasDocument['nodes'][number] = {
      id: 'source-node',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: '角色素材节点',
        mode: 'source',
        mediaType: 'image',
        assetId: connectedAsset.id,
      },
    };
    const promptDocument: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '把 ' },
        {
          type: 'mention',
          mentionId: 'm-connected',
          assetId: connectedAsset.id,
          assetVersion: 2,
          label: '连接角色图.png',
          entityName: '角色甲',
          mediaType: 'image',
        },
        { type: 'text', text: ' 与 ' },
        {
          type: 'mention',
          mentionId: 'm-manual',
          assetId: manualAsset.id,
          assetVersion: 4,
          label: '独立上传图.png',
          mediaType: 'image',
        },
        { type: 'text', text: ' 合成。' },
      ],
    };
    const targetNode = {
      ...imageNode('target-image', 'image-model'),
      data: {
        ...imageNode('target-image', 'image-model').data,
        promptDocument,
        prompt: renderPromptDocument(promptDocument),
        resourceRefs: [
          {
            id: createConnectedResourceReferenceId('source-node', connectedAsset.id),
            assetId: connectedAsset.id,
            assetVersion: 2,
            mediaType: 'image' as const,
            name: '角色甲',
            attached: true,
          },
          {
            id: 'reference:manual-upload',
            assetId: manualAsset.id,
            assetVersion: 4,
            mediaType: 'image' as const,
            name: '独立上传图',
            attached: true,
          },
        ],
      },
    };
    canvas = {
      revision: 1,
      nodes: [sourceNode, targetNode],
      edges: [
        {
          id: 'edge-source-target',
          sourceNodeId: sourceNode.id,
          targetNodeId: targetNode.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    resourceAssets = [connectedAsset, manualAsset];
    await renderCanvas(0);

    await act(async () => view.canvas!.onDeleteNode?.(sourceNode.id));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await waitFor(() => expect(view.canvas!.nodes.map((node) => node.id)).toEqual([targetNode.id]));
    expect(view.canvas!.edges).toEqual([]);
    const updatedTarget = view.canvas!.nodes[0]!;
    expect(updatedTarget.data.resourceRefs).toEqual([
      expect.objectContaining({ id: 'reference:manual-upload', assetId: manualAsset.id }),
    ]);
    expect(updatedTarget.data.prompt).toBe('把 角色甲 与 独立上传图 合成。');
    expect(updatedTarget.data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '把 角色甲 与 ' },
      {
        type: 'mention',
        mentionId: 'm-manual',
        assetId: manualAsset.id,
        assetVersion: 4,
        label: '独立上传图.png',
        mediaType: 'image',
      },
      { type: 'text', text: ' 合成。' },
    ]);
    expect(updatedTarget.data.stale).toBe(true);
    const batchDeleteCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/v1/assets/batch-delete'),
    );
    expect(batchDeleteCalls).toHaveLength(0);

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(2));
    expect(view.canvas!.edges).toHaveLength(1);
    expect(
      view
        .canvas!.nodes.find((node) => node.id === targetNode.id)
        ?.data.resourceRefs?.map((ref) => ref.assetId),
    ).toEqual([connectedAsset.id, manualAsset.id]);
  });

  it('下游图片节点正在运行时，删除上游已连接资源节点会被拒绝并保留节点、连线和引用', async () => {
    const connectedAsset: Asset = { ...asset, id: 'busy-downstream-asset', latestVersion: 1 };
    const sourceNode: CanvasDocument['nodes'][number] = {
      id: 'source-node',
      type: 'image',
      position: { x: 0, y: 0 },
      data: { label: '上游素材', mode: 'source', mediaType: 'image', assetId: connectedAsset.id },
    };
    const runningTarget = {
      ...imageNode('running-image', 'image-model'),
      data: {
        ...imageNode('running-image', 'image-model').data,
        label: '运行中图片节点',
        runStatus: 'running' as const,
        resourceRefs: [
          {
            id: createConnectedResourceReferenceId('source-node', connectedAsset.id),
            assetId: connectedAsset.id,
            assetVersion: 1,
            mediaType: 'image' as const,
            name: '上游素材',
            attached: true,
          },
        ],
      },
    };
    canvas = {
      revision: 1,
      nodes: [sourceNode, runningTarget],
      edges: [
        {
          id: 'edge-source-running',
          sourceNodeId: sourceNode.id,
          targetNodeId: runningTarget.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    resourceAssets = [connectedAsset];
    await renderCanvas(0);

    await act(async () => view.canvas!.onDeleteNode?.(sourceNode.id));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    expect(await screen.findByText(/正在运行或保存，暂不能断开连线/)).toBeVisible();
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual([sourceNode.id, runningTarget.id]);
    expect(view.canvas!.edges).toHaveLength(1);
    expect(
      view.canvas!.nodes.find((node) => node.id === runningTarget.id)?.data.resourceRefs,
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/assets/batch-delete')),
    ).toBe(false);
  });

  it('通过底层 onNodesChange remove 删除已连接资源节点时同步清理下游图片节点的连线、引用与提及', async () => {
    const connectedAsset: Asset = { ...asset, id: 'remove-change-asset', latestVersion: 3 };
    const sourceNode: CanvasDocument['nodes'][number] = {
      id: 'source-node',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: '底层删除素材',
        mode: 'source',
        mediaType: 'image',
        assetId: connectedAsset.id,
      },
    };
    const promptDocument: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'mention',
          mentionId: 'm-remove',
          assetId: connectedAsset.id,
          assetVersion: 3,
          label: '原资源名称',
          mediaType: 'image',
        },
        { type: 'text', text: ' 风格化' },
      ],
    };
    const targetNode = {
      ...imageNode('target-image', 'image-model'),
      data: {
        ...imageNode('target-image', 'image-model').data,
        promptDocument,
        prompt: renderPromptDocument(promptDocument),
        resourceRefs: [
          {
            id: createConnectedResourceReferenceId('source-node', connectedAsset.id),
            assetId: connectedAsset.id,
            assetVersion: 3,
            mediaType: 'image' as const,
            name: '原资源名称',
            attached: true,
          },
        ],
      },
    };
    canvas = {
      revision: 1,
      nodes: [sourceNode, targetNode],
      edges: [
        {
          id: 'edge-remove',
          sourceNodeId: sourceNode.id,
          targetNodeId: targetNode.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    resourceAssets = [connectedAsset];
    await renderCanvas(0);

    act(() => view.canvas!.onNodesChange([{ type: 'remove', id: sourceNode.id }]));

    expect(view.canvas!.nodes.map((node) => node.id)).toEqual([targetNode.id]);
    expect(view.canvas!.edges).toEqual([]);
    expect(view.canvas!.nodes[0]?.data.resourceRefs).toEqual([]);
    expect(view.canvas!.nodes[0]?.data.prompt).toBe('原资源名称 风格化');
    expect(view.canvas!.nodes[0]?.data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '原资源名称 风格化' },
    ]);
  });

  it('提交请求未返回运行记录时也禁止删除与清空，完成后可删除', async () => {
    canvas.nodes = [imageNode('pending', 'image-model')];
    const pending = pendingNodeRuns(['pending'], true);
    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(pending.posts).toEqual(['pending']));
    act(() => {
      view.canvas!.onDeleteNode?.('pending');
      view.canvas!.onNodesChange([{ type: 'remove', id: 'pending' }]);
      void view.canvas!.onClearCanvas?.();
    });
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['pending']);
    expect(screen.queryByRole('dialog', { name: '清空画布' })).not.toBeInTheDocument();
    await act(async () => {
      pending.creates.get('pending')!.resolve(json({ run: pending.runs.get('pending') }, 202));
      pending.polls
        .get('pending')!
        .resolve(
          json({ run: { ...pending.runs.get('pending'), status: 'succeeded', progress: 100 } }),
        );
    });
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    await act(async () => view.canvas!.onDeleteNode?.('pending'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    expect(pending.posts).toEqual(['pending']);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/cancel'))).toBe(false);
  });

  it.each(['提交中', '轮询中'])(
    '生成%s切换项目会终止旧查询，保留原提交，不串入同名节点',
    async (stage) => {
      canvas.nodes = [imageNode('a', 'image-model')];
      const pending = pendingNodeRuns(['a'], stage === '提交中');
      await renderCanvas(1);
      act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
      await waitFor(() => expect(pending.posts).toEqual(['a']));
      const polling = () =>
        fetchMock.mock.calls.find(([url]) => String(url).endsWith('/runs/run-a'));
      if (stage === '轮询中') await waitFor(() => expect(polling()).toBeDefined());
      const post = fetchMock.mock.calls.find(
        ([url, init]) => String(url).endsWith('/nodes/a/runs') && init?.method === 'POST',
      );
      const oldRun = pending.runs.get('a')!;
      // 即使服务端列表误混入同名旧记录，也不应在新项目恢复它。
      projectRuns = [oldRun];
      canvas = { revision: 1, nodes: [emptyNode('a')], edges: [] };
      act(() => {
        window.history.pushState(null, '', '/projects/' + secondProject.id);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await waitFor(() => expect(view.canvas?.projectId).toBe(secondProject.id));
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith('/' + secondProject.id + '/runs'),
          ),
        ).toBe(true),
      );
      expect(post?.[1]?.signal.aborted).toBe(false);
      if (stage === '轮询中') expect(polling()?.[1]?.signal.aborted).toBe(true);
      await act(async () => {
        pending.creates.get('a')!.resolve(json({ run: oldRun }, 202));
        pending.polls.get('a')!.resolve(json({ run: { ...oldRun, status: 'succeeded' } }));
      });
      if (stage === '提交中') expect(polling()).toBeUndefined();
      expect(view.canvas?.nodes[0]?.data.runStatus).toBeUndefined();
      expect(view.canvas?.busyNodeIds?.size).toBe(0);
      expect(pending.posts).toEqual(['a']);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/cancel'))).toBe(false);
    },
  );

  it('轮询失败不解除服务端仍在运行的节点，不自动重发创建请求', async () => {
    canvas.nodes = [imageNode('a', 'image-model')];
    const pending = pendingNodeRuns(['a']);
    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(pending.posts).toEqual(['a']));
    await act(async () => pending.polls.get('a')!.reject(new Error('运行结果未确认')));
    await screen.findByText('运行结果未确认');
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    expect(pending.posts).toEqual(['a']);
  });

  it('视频失败并收到退款回执后提示原任务状态及费用结果', async () => {
    canvas.nodes = [videoNode('video-node', 'video-old')];
    projectRuns = [
      videoRunRecord({
        status: 'failed',
        error: '视频平台任务失败；NewAPI 费用已退还',
        providerJob: {
          id: 'provider-job-video-refunded',
          provider: 'newapi',
          status: 'failed',
          progress: 100,
          payload: { refundStatus: 'refunded' },
          createdAt: '2026-09-25T00:00:00.000Z',
          updatedAt: '2026-09-25T00:01:00.000Z',
        },
      }),
    ];
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe('failed'));
    expect(
      (await screen.findByText('视频平台任务失败；NewAPI 费用已退还')).closest(
        '.ant-message-notice-error',
      ),
    ).toBeInTheDocument();
  });

  it('批量创建结果不明时每份只发送一次，重复点击不会再次提交', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, generationCount: 3 } }];
    const api = fetchMock.getMockImplementation()!;
    const posts: string[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/nodes/') && init?.method === 'POST') {
        posts.push(String(input));
        return Promise.reject(new Error('创建结果 unknown，请先核对运行记录'));
      }
      return api(input, init);
    });
    await renderCanvas(1);
    act(() => {
      view.canvas!.onRunNode(view.canvas!.nodes[0]);
      view.canvas!.onRunNode(view.canvas!.nodes[0]);
    });
    await screen.findByText(/已确认受理 0 份.*创建结果 unknown，请先核对运行记录/);
    expect(posts).toHaveLength(3);
    expect(new Set(posts).size).toBe(3);
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.busyNodeIds?.size).toBe(0);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').submitting).toBe(false);
  });

  it('批量收到旧服务的明确限流后，停止操作会同时唤醒所有重试等待', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, generationCount: 3 } }];
    const api = fetchMock.getMockImplementation()!;
    const posts: string[] = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/nodes/') && init?.method === 'POST') {
        posts.push(String(input));
        return Promise.resolve(json({ code: 'rate_limit_exceeded', retryAfterSeconds: 60 }, 429));
      }
      return api(input, init);
    });
    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(new Set(posts).size).toBe(3);
    await confirmStop('a');
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    expect(posts).toHaveLength(3);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false);
  });

  it('批量 409 等待读取修订时停止，读取返回后不再提交', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, generationCount: 2 } }];
    const api = fetchMock.getMockImplementation()!;
    const read = pendingResponse();
    const posts: string[] = [];
    let freshReads = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (/^\/v1\/nodes\/[^/]+\/runs$/.test(path) && init?.method === 'POST') {
        posts.push(path);
        return Promise.resolve(
          json({ code: 'revision_conflict', revision: canvas.revision + 1 }, 409),
        );
      }
      if (posts.length && path.endsWith('/canvas') && init?.cache === 'no-store') {
        freshReads += 1;
        return read.promise;
      }
      return api(input, init);
    });
    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(freshReads).toBe(1));
    expect(posts).toHaveLength(2);
    await confirmStop('a');
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(true);
    await act(async () =>
      read.resolve(json({ canvas: { ...canvas, revision: canvas.revision + 1 } })),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    expect(posts).toHaveLength(2);
    expect(freshReads).toBe(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false);
  });

  it('创建响应未返回时立即停止，取得 runId 后只取消一次', async () => {
    canvas.nodes = [imageNode('a', 'image-model')];
    const api = fetchMock.getMockImplementation()!;
    const create = pendingResponse();
    const poll = pendingResponse();
    const run = runRecord({
      id: 'run-stop-pending',
      targetNodeId: 'a',
      status: 'running',
      progress: 10,
      error: undefined,
    });
    let createCalls = 0;
    let cancelCalls = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/nodes/a/runs' && init?.method === 'POST') {
        createCalls += 1;
        return create.promise;
      }
      if (path === '/v1/runs/' + run.id + '/cancel' && init?.method === 'POST') {
        cancelCalls += 1;
        return Promise.resolve(json({ run: { ...run, status: 'cancel_requested' } }));
      }
      if (path === '/v1/runs/' + run.id && (!init?.method || init.method === 'GET'))
        return poll.promise;
      return api(input, init);
    });

    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(createCalls).toBe(1));
    let dialog = await openStopConfirmation('a');
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(false);
    expect(cancelCalls).toBe(0);
    await userEvent.click(within(dialog).getByRole('button', { name: '继续生成' }));
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(false);
    dialog = await openStopConfirmation('a');
    await userEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a')).toMatchObject({
      stoppable: true,
      stopRequested: true,
    });

    await act(async () => create.resolve(json({ run }, 202)));
    await waitFor(() => expect(cancelCalls).toBe(1));
    act(() => view.canvas!.onStopNode?.('a'));
    expect(screen.queryByRole('dialog', { name: '取消当前生成？' })).not.toBeInTheDocument();
    expect(cancelCalls).toBe(1);
    expect(createCalls).toBe(1);

    await act(async () =>
      poll.resolve(json({ run: { ...run, status: 'cancelled', progress: 10 } })),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
  });

  it('并行提交后停止批次，迟到的回执取消失败可重试且不重发创建请求', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, generationCount: 3 } }];
    const api = fetchMock.getMockImplementation()!;
    const create = pendingResponse();
    const poll = pendingResponse();
    const posts: string[] = [];
    let cancelCalls = 0;
    let createdRun: RunRecord | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      const match = path.match(/^\/v1\/nodes\/([^/]+)\/runs$/);
      if (match && init?.method === 'POST') {
        posts.push(match[1]!);
        return posts.length === 1 ? create.promise : api(input, init);
      }
      if (
        createdRun &&
        path === '/v1/runs/' + createdRun.id + '/cancel' &&
        init?.method === 'POST'
      ) {
        cancelCalls += 1;
        return cancelCalls === 1
          ? Promise.resolve(json({ error: '合成取消失败' }, 503))
          : Promise.resolve(json({ run: { ...createdRun, status: 'cancel_requested' } }));
      }
      if (
        createdRun &&
        path === '/v1/runs/' + createdRun.id &&
        (!init?.method || init.method === 'GET')
      )
        return poll.promise;
      return api(input, init);
    });

    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(new Set(posts).size).toBe(3);
    await confirmStop('a');
    createdRun = runRecord({
      id: 'run-batch-stop-retry',
      targetNodeId: posts[0]!,
      status: 'running',
      progress: 10,
      error: undefined,
    });
    await act(async () => create.resolve(json({ run: createdRun }, 202)));

    await screen.findByText('合成取消失败');
    expect(cancelCalls).toBe(1);
    expect(posts).toHaveLength(3);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(false);

    await confirmStop('a');
    await waitFor(() => expect(cancelCalls).toBe(2));
    expect(posts).toHaveLength(3);
    await act(async () =>
      poll.resolve(json({ run: { ...createdRun, status: 'cancelled', progress: 10 } })),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
  });

  it('同批回执滞后时终态成员可重跑，旧停止确认和清理只影响旧批', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, generationCount: 2 } }];
    const api = fetchMock.getMockImplementation()!;
    const rootReceipt = pendingResponse();
    const oldMemberRead = pendingResponse();
    const retryReceipt = pendingResponse();
    const posts: string[] = [];
    const cancellations: string[] = [];
    let oldMemberReads = 0;
    const firstRun = runRecord({
      id: 'batch-first',
      targetNodeId: 'a',
      status: 'running',
      progress: 10,
    });
    let memberRun!: RunRecord;
    let emit!: Parameters<typeof auth.openAuthEventStream>[1];
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      const match = /^\/v1\/nodes\/([^/]+)\/runs$/.exec(path);
      if (match && init?.method === 'POST') {
        const id = match[1]!;
        posts.push(id);
        if (id === 'a') return rootReceipt.promise;
        if (posts.length > 2) return retryReceipt.promise;
        memberRun = runRecord({
          id: 'batch-member',
          targetNodeId: id,
          status: 'running',
          progress: 10,
        });
        return Promise.resolve(json({ run: memberRun }, 202));
      }
      if (path === '/v1/runs/batch-member') {
        oldMemberReads += 1;
        if (oldMemberReads === 1) return oldMemberRead.promise;
        return Promise.resolve(json({ run: memberRun }));
      }
      if (path === '/v1/runs/batch-first') return Promise.resolve(json({ run: firstRun }));
      if (path.endsWith('/cancel') && init?.method === 'POST') {
        cancellations.push(path);
        return Promise.resolve(
          json({ run: { ...firstRun, status: 'cancelled', progress: 100, error: undefined } }),
        );
      }
      return api(input, init);
    });

    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(posts).toHaveLength(2));
    const memberId = posts[1]!;
    const member = () => view.canvas!.nodes.find((entry) => entry.id === memberId)!;
    const dialog = await openStopConfirmation(memberId);
    await waitFor(() => expect(oldMemberReads).toBe(1));
    act(() =>
      emit('run.updated', JSON.stringify({ ...memberRun, status: 'succeeded', progress: 100 })),
    );
    await waitFor(() => {
      expect(view.canvas!.busyNodeIds?.has(memberId)).toBe(false);
      expect(view.canvas!.busyNodeIds?.has('a')).toBe(true);
    });
    act(() => view.canvas!.onRunNode(member()));
    await waitFor(() => expect(posts).toEqual(['a', memberId, memberId]));

    await userEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
    expect(cancellations).toEqual([]);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot(memberId)).toMatchObject({
      submitting: true,
      stopRequested: false,
    });
    await act(async () => rootReceipt.resolve(json({ run: firstRun }, 202)));
    await screen.findByText(/已完成 1\/2 份，已确认受理 2 份/);
    expect(cancellations).toEqual(['/v1/runs/batch-first/cancel']);
    expect(view.canvas!.busyNodeIds?.has(memberId)).toBe(true);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot(memberId)).toMatchObject({
      submitting: true,
      stopRequested: false,
    });
    act(() => view.canvas!.onRunNode(member()));
    expect(posts).toHaveLength(3);

    const retryRun = {
      ...memberRun,
      id: 'batch-retry',
      status: 'succeeded',
      progress: 100,
    } as const;
    await act(async () => retryReceipt.resolve(json({ run: retryRun }, 202)));
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    await act(async () =>
      oldMemberRead.resolve(json({ run: { ...memberRun, updatedAt: '2026-09-25T00:02:00.000Z' } })),
    );
    expect(view.canvas!.runRecords?.[memberId]?.id).toBe(retryRun.id);
    expect(oldMemberReads).toBe(1);
    expect(cancellations).toHaveLength(1);
  });

  it('终态回执仍须等手工输出绑定保存完毕才解除节点锁', async () => {
    const node = imageNode('a', 'image-model');
    canvas.nodes = [{ ...node, data: { ...node.data, manualOutput: true } }];
    const api = fetchMock.getMockImplementation()!;
    const save = pendingResponse();
    let saved: CanvasDocument | undefined;
    let holdOutputSave = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (holdOutputSave && String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        const data = JSON.parse(String(init.body)) as CanvasDocument;
        if (data.nodes[0]?.data.manualOutputRunId) {
          saved = { ...data, revision: canvas.revision + 1 };
          holdOutputSave = false;
          return save.promise;
        }
      }
      return api(input, init);
    });

    await renderCanvas(0);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(saved?.nodes[0]?.data.manualOutputRunId).toBeTruthy());
    expect(view.canvas!.busyNodeIds?.has(node.id)).toBe(true);
    act(() => {
      view.canvas!.onRunNode(view.canvas!.nodes[0]);
      view.canvas!.onDeleteNode?.(node.id);
    });
    expect(view.canvas!.nodes).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url).endsWith('/nodes/a/runs') && init?.method === 'POST',
      ),
    ).toHaveLength(1);
    await act(async () => {
      canvas = saved!;
      save.resolve(json({ canvas }));
    });
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
  });

  it('账号切换后丢弃迟到的创建响应和原会话停止意图', async () => {
    canvas.nodes = [imageNode('a', 'image-model')];
    const api = fetchMock.getMockImplementation()!;
    const create = pendingResponse();
    const run = runRecord({
      id: 'run-stale-session',
      targetNodeId: 'a',
      status: 'running',
      progress: 10,
      error: undefined,
    });
    let cancelCalls = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/nodes/a/runs' && init?.method === 'POST') return create.promise;
      if (path === '/v1/runs/' + run.id + '/cancel' && init?.method === 'POST') {
        cancelCalls += 1;
        return Promise.resolve(json({ run: { ...run, status: 'cancel_requested' } }));
      }
      return api(input, init);
    });

    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) => String(url).endsWith('/v1/nodes/a/runs') && init?.method === 'POST',
        ),
      ).toHaveLength(1),
    );
    await confirmStop('a');
    act(() =>
      auth.persistAuthSession({ ...session, user: { ...session.user, id: 'next-account' } }),
    );
    await waitFor(() =>
      expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stoppable).toBe(false),
    );

    await act(async () => create.resolve(json({ run }, 202)));
    await waitFor(() => expect(cancelCalls).toBe(0));
    expect(view.canvas!.nodes.find((entry) => entry.id === 'a')?.data.runStatus).toBeUndefined();
    expect(screen.queryByText(/run-stale-session|已请求停止运行/)).not.toBeInTheDocument();
  });

  it('恢复运行的停止请求并发去重，失败后允许重试', async () => {
    canvas.nodes = [imageNode('a', 'image-model')];
    const run = runRecord({ id: 'restored-stop-a', targetNodeId: 'a', status: 'running' });
    projectRuns = [run];
    const api = fetchMock.getMockImplementation()!;
    const cancellation = pendingResponse();
    let cancelCalls = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/runs/restored-stop-a/cancel') && init?.method === 'POST') {
        cancelCalls += 1;
        return cancelCalls === 1
          ? cancellation.promise
          : Promise.resolve(json({ run: { ...run, status: 'cancel_requested' } }));
      }
      return api(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe('running'));
    const dialog = await openStopConfirmation('a');
    act(() => view.canvas!.onStopNode?.('a'));
    expect(screen.getAllByRole('dialog', { name: '取消当前生成？' })).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: '确认取消' }));
    expect(cancelCalls).toBe(1);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(true);
    await act(async () => {
      cancellation.resolve(json({ error: '合成取消失败' }, 503));
    });
    await waitFor(() =>
      expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(false),
    );
    await confirmStop('a');
    expect(cancelCalls).toBe(2);
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').stopRequested).toBe(true);
    act(() => view.canvas!.onStopNode?.('a'));
    expect(screen.queryByRole('dialog', { name: '取消当前生成？' })).not.toBeInTheDocument();
    expect(cancelCalls).toBe(2);
  });

  it('已是 cancel_requested 的恢复运行不重复发送取消请求', async () => {
    canvas.nodes = [imageNode('a', 'image-model')];
    projectRuns = [
      runRecord({ id: 'run-cancel-requested', targetNodeId: 'a', status: 'cancel_requested' }),
    ];
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe('cancel_requested'));

    act(() => view.canvas!.onStopNode?.('a'));
    expect(screen.queryByRole('dialog', { name: '取消当前生成？' })).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/run-cancel-requested/cancel') && init?.method === 'POST',
      ),
    ).toHaveLength(0);
  });

  it('多个生成等待同一次保存后仍串行保存新修订，不并行 PATCH 或重发生成', async () => {
    canvas.nodes = ['a', 'b', 'c'].map((id) => imageNode(id, 'image-model'));
    const pending = pendingNodeRuns(['a', 'b', 'c'], true);
    const api = fetchMock.getMockImplementation()!;
    const saves: Array<{ gate: ReturnType<typeof pendingResponse>; document: CanvasDocument }> = [];
    let inFlight = 0;
    let maximumInFlight = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        const gate = pendingResponse();
        saves.push({ gate, document: JSON.parse(String(init.body)) });
        maximumInFlight = Math.max(maximumInFlight, ++inFlight);
        return gate.promise.finally(() => {
          inFlight -= 1;
        });
      }
      return api(input, init);
    });
    await renderCanvas(3);
    fillNode('a', '第一版');
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(view.canvas!.nodeRunControlStore?.getSnapshot('a').submitting).toBe(true);
    fillNode('b', '保存期间的第二版');
    act(() => {
      view.canvas!.onRunNode(view.canvas!.nodes[1]);
      view.canvas!.onRunNode(view.canvas!.nodes[2]);
    });
    expect(pending.posts).toEqual([]);
    for (const id of ['a', 'b', 'c']) {
      expect(view.canvas!.nodeRunControlStore?.getSnapshot(id).submitting).toBe(true);
    }
    await act(async () =>
      saves[0].gate.resolve(json({ canvas: { ...saves[0].document, revision: 2 } })),
    );
    await waitFor(() => expect(saves.length).toBeGreaterThanOrEqual(2));
    expect(saves).toHaveLength(2);
    expect(maximumInFlight).toBe(1);
    expect(saves[1].document.revision).toBe(2);
    expect(saves[1].document.nodes.find((node) => node.id === 'b')?.data.prompt).toBe(
      '保存期间的第二版',
    );
    await act(async () =>
      saves[1].gate.resolve(json({ canvas: { ...saves[1].document, revision: 3 } })),
    );
    await waitFor(() => expect(pending.posts).toHaveLength(3));
    expect(new Set(pending.posts)).toEqual(new Set(['a', 'b', 'c']));
    await act(async () => {
      for (const [id, gate] of pending.creates) {
        gate.resolve(json({ run: pending.runs.get(id) }, 202));
      }
      for (const [id, gate] of pending.polls) {
        gate.resolve(
          json({ run: { ...pending.runs.get(id), status: 'succeeded', progress: 100 } }),
        );
      }
    });
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
    expect(maximumInFlight).toBe(1);
  });

  it('A 上传内容时只锁 A，B 仍可生成且内容失败不会解除 B 的锁', async () => {
    canvas.nodes = [imageNode('a', 'image-model'), imageNode('b', 'image-model')];
    const pending = pendingNodeRuns(['b']);
    const api = fetchMock.getMockImplementation()!;
    const upload = pendingResponse();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/v1/assets/uploads/init') ? upload.promise : api(input, init),
    );
    await renderCanvas(2);
    const file = new File(['image'], 'local.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    let uploading!: Promise<void>;
    act(() => {
      uploading = view.canvas!.nodeContentHandlers!.upload('a', file, vi.fn());
      view.canvas!.onRunNode(view.canvas!.nodes[0]);
    });
    const uploadResult = uploading.catch((error: Error) => error.message);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/uploads/init'))).toBe(
        true,
      ),
    );
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a']));
    act(() => {
      view.canvas!.onNodeSelect(view.canvas!.nodes[1]);
      view.canvas!.onRunNode(view.canvas!.nodes[1]);
    });
    await waitFor(() => expect(pending.posts).toEqual(['b']));
    expect(view.canvas!.busyNodeIds).toEqual(new Set(['a', 'b']));
    await act(async () => upload.resolve(json({ error: '合成上传失败' }, 500)));
    expect(await uploadResult).toBe('合成上传失败');
    await waitFor(() => expect(view.canvas!.busyNodeIds).toEqual(new Set(['b'])));
    await act(async () =>
      pending.polls.get('b')!.resolve(
        json({
          run: { ...pending.runs.get('b'), status: 'succeeded', progress: 100 },
        }),
      ),
    );
    await waitFor(() => expect(view.canvas!.busyNodeIds?.size).toBe(0));
  });

  it('连线改名只持久化目标 resourceRefs，保留提示词、视频模式、文件名、其它引用和连线并可撤销', async () => {
    const retained = {
      id: 'other-ref',
      assetId: 'other-asset',
      mediaType: 'image' as const,
      name: '背景',
    };
    canvas.nodes = [
      {
        ...imageNode('source', 'image-model'),
        data: { label: '原图片节点', mediaType: 'image', mode: 'source', assetId: asset.id },
      },
      {
        ...emptyNode('target'),
        type: 'video',
        data: {
          label: '视频',
          mode: 'generate',
          mediaType: 'video',
          prompt: '保持原提示词',
          videoMode: 'first_frame',
          resourceRefs: [retained],
        },
      },
      {
        ...emptyNode('downstream'),
        data: { ...emptyNode('downstream').data, prompt: '下游提示词' },
      },
    ];
    canvas.edges = [
      {
        id: 'input',
        sourceNodeId: 'source',
        targetNodeId: 'target',
        sourceHandle: 'output:image',
        targetHandle: 'input:firstFrame',
        order: 0,
      },
      {
        id: 'downstream',
        sourceNodeId: 'target',
        targetNodeId: 'downstream',
        sourceHandle: 'output:video',
        targetHandle: 'input:content',
        order: 0,
      },
    ];
    await renderCanvas(0);
    const edges = structuredClone(view.canvas!.edges);
    const sourceData = structuredClone(view.canvas!.nodes[0].data);
    act(() => {
      view.canvas!.onNodeSelect(view.canvas!.nodes[2]);
      view.canvas!.onConnectedResourceRename!(asset.id, ' 主角 ', 'target');
    });
    const renamed = view.canvas!.nodes.find((node) => node.id === 'target')!;
    expect(renamed.data).toMatchObject({
      prompt: '保持原提示词',
      videoMode: 'first_frame',
      stale: true,
      resourceRefs: [
        retained,
        {
          id: 'connected:' + asset.id,
          assetId: asset.id,
          mediaType: 'image',
          name: '主角',
        },
      ],
    });
    expect(renamed.data.promptDocument).toBeUndefined();
    expect(view.canvas!.nodes[0].data).toEqual(sourceData);
    expect(view.canvas!.nodes[2].data).toMatchObject({ stale: true, prompt: '下游提示词' });
    expect(view.canvas!.nodes[2].data.resourceRefs).toBeUndefined();
    expect(view.canvas!.edges).toEqual(edges);
    expect(view.canvas!.assets?.find((item) => item.id === asset.id)?.name).toBe(asset.name);
    await waitFor(() =>
      expect(canvas.nodes.find((node) => node.id === 'target')?.data.resourceRefs).toEqual(
        renamed.data.resourceRefs,
      ),
    );
    expect(renameRequests()).toHaveLength(0);
    act(() => view.canvas!.onConnectedResourceRename!(asset.id, '配角', 'target'));
    expect(view.canvas!.nodes.find((node) => node.id === 'target')?.data.resourceRefs).toEqual([
      retained,
      {
        id: 'connected:' + asset.id,
        assetId: asset.id,
        mediaType: 'image',
        name: '配角',
      },
    ]);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.find((node) => node.id === 'target')?.data.resourceRefs).toEqual(
      renamed.data.resourceRefs,
    );
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.find((node) => node.id === 'target')?.data.resourceRefs).toEqual([
      retained,
    ]);
    expect(view.canvas!.edges).toEqual(edges);
    act(() => view.canvas!.onEdgesChange([{ type: 'remove', id: 'input' }]));
    expect(() => view.canvas!.onConnectedResourceRename!(asset.id, '失效别名', 'target')).toThrow(
      '连线资源已移除',
    );
    expect(view.canvas!.nodes.find((node) => node.id === 'target')?.data.resourceRefs).toEqual([
      retained,
    ]);
  });

  it('只有旧正文引用且无资料池或连线时立即改名，保留冻结版本和普通正文', async () => {
    const mention = {
      type: 'mention' as const,
      mentionId: 'legacy-independent-image',
      assetId: asset.id,
      assetVersion: 3,
      mediaType: 'image' as const,
      label: asset.name,
      entityName: '旧别名',
    };
    const document: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '保持正文；' },
        mention,
        { type: 'text', text: '；主角是普通文字。' },
      ],
    };
    const prompt = renderPromptDocument(document);
    resourceAssets = [{ ...asset, latestVersion: 9 }];
    canvas.nodes = [
      {
        ...imageNode('target', 'image-model'),
        data: { ...imageNode('target', 'image-model').data, prompt, promptDocument: document },
      },
    ];
    canvas.edges = [];
    await renderCanvas(0);
    expect(view.canvas!.nodes[0].data.resourceRefs).toBeUndefined();

    act(() => view.canvas!.onConnectedResourceRename!(asset.id, '主角', 'target', 3));

    const renamed = view.canvas!.nodes[0].data;
    expect(renamed.resourceRefs).toEqual([
      expect.objectContaining({
        assetId: asset.id,
        assetVersion: 3,
        mediaType: 'image',
        name: '主角',
        attached: true,
      }),
    ]);
    expect(renamed.prompt).toBe(prompt);
    expect(renderPromptDocument(renamed.promptDocument!)).toBe(prompt);
    expect(renamed.promptDocument?.blocks.filter((block) => block.type === 'mention')).toEqual([
      { ...mention, inline: true, entityName: '主角' },
    ]);
    expect(view.canvas!.edges).toEqual([]);
    expect(view.canvas!.assets?.find((item) => item.id === asset.id)?.name).toBe(asset.name);
    await waitFor(() => expect(canvas.nodes[0].data.resourceRefs).toEqual(renamed.resourceRefs));
    expect(canvas.nodes[0].data.prompt).toBe(prompt);
    expect(renameRequests()).toHaveLength(0);
  });

  it.each([false, true])(
    '连线改名复用旧 resourceRef，优先 connected 身份（已有专用引用：%s），满 40 项仍可改名',
    async (hasConnectedReference) => {
      const legacy = {
        id: 'imported-reference',
        assetId: asset.id,
        mediaType: 'image' as const,
        name: '导入别名',
        assetVersion: 3,
      };
      const connected = {
        ...legacy,
        id: 'connected:' + asset.id,
        name: '连线别名',
        assetVersion: 7,
      };
      const others = Array.from({ length: hasConnectedReference ? 38 : 39 }, (_, index) => ({
        id: 'retained-' + index,
        assetId: 'other-asset-' + index,
        mediaType: 'image' as const,
        name: '其它资源' + index,
      }));
      const references = [legacy, ...others, ...(hasConnectedReference ? [connected] : [])];
      canvas.nodes = [
        {
          ...imageNode('source', 'image-model'),
          data: { label: '原图片节点', mode: 'source', mediaType: 'image', assetId: asset.id },
        },
        {
          ...imageNode('target', 'image-model'),
          data: { ...imageNode('target', 'image-model').data, resourceRefs: references },
        },
      ];
      canvas.edges = [
        {
          id: 'input',
          sourceNodeId: 'source',
          targetNodeId: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
          order: 0,
        },
      ];
      await renderCanvas(0);
      act(() => view.canvas!.onConnectedResourceRename!(asset.id, ' 主角 ', 'target'));
      const updatedId = hasConnectedReference ? connected.id : legacy.id;
      const expected = references.map((reference) =>
        reference.id === updatedId ? { ...reference, name: '主角' } : reference,
      );
      expect(view.canvas!.nodes[1].data.resourceRefs).toEqual(expected);
      await waitFor(() => expect(canvas.nodes[1].data.resourceRefs).toEqual(expected));
      act(() => view.canvas!.onConnectedResourceRename!(asset.id, '配角', 'target'));
      expect(view.canvas!.nodes[1].data.resourceRefs).toHaveLength(40);
      expect(
        view.canvas!.nodes[1].data.resourceRefs?.find((reference) => reference.id === updatedId),
      ).toEqual({ ...(hasConnectedReference ? connected : legacy), name: '配角' });
      expect(view.canvas!.assets?.find((item) => item.id === asset.id)?.name).toBe(asset.name);
      expect(renameRequests()).toHaveLength(0);
    },
  );

  it('连线别名经历提示词修改、同资源改名和删除最后提及后仍保留，切换节点及重载读取保存值', async () => {
    const otherReference = {
      id: 'other-node-ref',
      assetId: asset.id,
      mediaType: 'image' as const,
      name: '另一节点别名',
    };
    canvas.nodes = [
      {
        ...imageNode('source', 'image-model'),
        data: { label: '原图片节点', mode: 'source', mediaType: 'image', assetId: asset.id },
      },
      {
        ...imageNode('target', 'image-model'),
        data: { ...imageNode('target', 'image-model').data, prompt: '保持文本' },
      },
      {
        ...emptyNode('other'),
        data: { ...emptyNode('other').data, prompt: '其它节点', resourceRefs: [otherReference] },
      },
    ];
    canvas.edges = [
      {
        id: 'input',
        sourceNodeId: 'source',
        targetNodeId: 'target',
        sourceHandle: 'output:image',
        targetHandle: 'input:content',
        order: 0,
      },
    ];
    const mounted = await renderCanvas(0);
    const originalEdges = structuredClone(view.canvas!.edges);
    act(() => view.canvas!.onConnectedResourceRename!(asset.id, '主角', 'target'));
    const firstAlias = [
      { id: 'connected:' + asset.id, assetId: asset.id, mediaType: 'image', name: '主角' },
    ];
    const mentioned: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '请绘制 ' },
        {
          type: 'mention',
          mentionId: 'mention-image',
          assetId: asset.id,
          mediaType: 'image',
          label: asset.name,
          entityName: '主角',
        },
      ],
    };
    act(() => view.canvas!.onPromptDocumentChange!(mentioned, 'target'));
    const attachedAlias = firstAlias;
    expect(view.canvas!.nodes[1].data.resourceRefs).toEqual(attachedAlias);
    const renamed: PromptDocument = {
      ...mentioned,
      blocks: mentioned.blocks.map((block) =>
        block.type === 'mention' ? { ...block, entityName: '配角' } : block,
      ),
    };
    act(() => {
      view.canvas!.onConnectedResourceRename!(asset.id, '配角', 'target');
      view.canvas!.onPromptDocumentChange!(renamed, 'target');
    });
    const finalAlias = [{ ...attachedAlias[0], name: '配角' }];
    expect(view.canvas!.nodes[1].data).toMatchObject({
      prompt: '请绘制 配角',
      resourceRefs: finalAlias,
    });
    const noMentions: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '没有提及的提示词' }],
    };
    act(() => view.canvas!.onPromptDocumentChange!(noMentions, 'target'));
    expect(view.canvas!.nodes[1].data.resourceRefs).toEqual(finalAlias);
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[2]));
    expect(view.canvas!.selectedNode?.data.resourceRefs).toEqual([otherReference]);
    act(() => view.canvas!.onNodeSelect(view.canvas!.nodes[1]));
    expect(view.canvas!.selectedNode?.data.resourceRefs).toEqual(finalAlias);
    await waitFor(() =>
      expect(canvas.nodes[1].data).toMatchObject({
        resourceRefs: finalAlias,
        promptDocument: noMentions,
        prompt: '没有提及的提示词',
      }),
    );
    mounted.unmount();
    view.canvas = null;
    await renderCanvas(0);
    expect(view.canvas!.nodes[1].data).toMatchObject({
      resourceRefs: finalAlias,
      promptDocument: noMentions,
      prompt: '没有提及的提示词',
    });
    expect(view.canvas!.nodes[2].data.resourceRefs).toEqual([otherReference]);
    expect(view.canvas!.edges).toEqual(originalEdges);
    expect(view.canvas!.assets?.find((item) => item.id === asset.id)?.name).toBe(asset.name);
    expect(renameRequests()).toHaveLength(0);
  });

  it('图片节点配置变化后重试复用原节点并创建新的运行', async () => {
    canvas = {
      revision: 1,
      nodes: [imageNode('image-node', 'image-new', 'credential-new')],
      edges: [],
    };
    const previousRun = runRecord({});
    currentRun = runRecord({
      id: 'run-image-new',
      status: 'succeeded',
      progress: 100,
      attempt: 1,
      modelAlias: 'image-new',
      snapshot: imageRunSnapshot(2, 'image-new'),
      createdAt: '2026-09-25T00:02:00.000Z',
      updatedAt: '2026-09-25T00:03:00.000Z',
      error: undefined,
    });
    projectRuns = [previousRun];

    await renderCanvas(1);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    await act(async () => {
      await view.canvas!.onRetryNode('image-node');
    });

    const retryRequests = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).includes('/v1/nodes/image-node/runs'),
    );
    expect(retryRequests).toHaveLength(1);
    expect(JSON.parse(String(retryRequests[0]?.[1]?.body))).toMatchObject({
      projectId: project.id,
      modelAlias: 'image-new',
      credentialId: 'credential-new',
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/v1/runs/run-image-failed/retry'),
      ),
    ).toBe(false);
    expect(view.canvas?.nodes.map((node) => node.id)).toEqual(['image-node']);
    expect(view.canvas?.nodes[0]?.data.runStatus).toBe('succeeded');
  });

  it('遗留空全能参考视频节点重试时直接拦截且不发送运行请求', async () => {
    const emptyVideo: CanvasDocument['nodes'][number] = {
      id: 'video-node',
      type: 'video',
      position: { x: 100, y: 100 },
      data: {
        label: '修改 视频生成节点 39',
        mode: 'generate',
        mediaType: 'video',
        videoMode: 'omni_reference',
        modelAlias: 'video-h3',
      },
    };
    canvas = { revision: 1, nodes: [emptyVideo], edges: [] };
    projectRuns = [videoRunRecord({ error: '生成超时，请重新提交' })];
    await renderCanvas(1);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    await expect(view.canvas!.onRetryNode('video-node')).rejects.toThrow(
      '当前节点没有保存提示词或参考素材，请先补充提示词或参考图后再生成',
    );
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
      ),
    ).toHaveLength(0);
  });

  it('状态未知的失败视频使用当前内容创建一次新 Run，内容不同时不弹确认', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-h3')], edges: [] };
    projectRuns = [
      videoRunRecord({
        error: '上游首次提交返回 502',
        errorCode: 'api_error',
        providerJob: {
          id: 'provider-job-unknown-502',
          provider: 'newapi',
          status: 'failed',
          progress: 100,
          payload: { sendStatus: 'unknown', statusCode: 502 },
          createdAt: '2026-09-25T00:00:00.000Z',
          updatedAt: '2026-09-25T00:01:00.000Z',
        },
      }),
    ];
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    await act(async () => {
      await view.canvas!.onRetryNode('video-node');
    });

    const submissions = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
    );
    expect(submissions).toHaveLength(1);
    expect(JSON.parse(String(submissions[0]?.[1]?.body))).toMatchObject({
      recreateFromRunId: 'run-video-failed',
      modelAlias: 'video-h3',
      parameters: { prompt: '生成视频' },
    });
    expect(JSON.parse(String(submissions[0]?.[1]?.body))).not.toHaveProperty(
      'confirmIdenticalSubmission',
    );
    expect(screen.queryByRole('dialog', { name: '确认创建新视频' })).not.toBeInTheDocument();
  });

  it('旧失败记录仅含固定送达提示时仍使用创建新视频协议', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-h3')], edges: [] };
    projectRuns = [
      videoRunRecord({
        error: '原请求可能已经送达，禁止重复创建',
        errorCode: undefined,
        providerJob: undefined,
      }),
    ];
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    await act(async () => {
      await view.canvas!.onRetryNode('video-node');
    });

    const submissions = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
    );
    expect(submissions).toHaveLength(1);
    expect(JSON.parse(String(submissions[0]?.[1]?.body))).toMatchObject({
      recreateFromRunId: 'run-video-failed',
    });
    expect(screen.queryByRole('dialog', { name: '确认创建新视频' })).not.toBeInTheDocument();
  });

  it('完全相同的状态未知视频仅在 API 409 后确认，并在同一锁内只创建一次', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-h3')], edges: [] };
    projectRuns = [videoRunRecord({ errorCode: 'VIDEO_SUBMISSION_UNKNOWN' })];
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/nodes/video-node/runs' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (body.confirmIdenticalSubmission !== true)
          return Promise.resolve(
            json(
              {
                code: 'IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED',
                error: '需要确认完全相同的状态未知请求',
                previousRunId: 'run-video-failed',
              },
              409,
            ),
          );
      }
      return api(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    let first!: Promise<void>;
    let duplicate!: Promise<void>;
    act(() => {
      first = view.canvas!.onRetryNode('video-node') as Promise<void>;
      duplicate = view.canvas!.onRetryNode('video-node') as Promise<void>;
    });
    const dialog = await screen.findByRole('dialog', { name: '确认创建新视频' });
    expect(dialog).toHaveTextContent('内容与状态未知的原请求完全一致，继续可能重复生成或计费');
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
      ),
    ).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: '继续创建' }));
    await act(async () => Promise.all([first, duplicate]));

    const submissions = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
    );
    expect(submissions).toHaveLength(2);
    expect(JSON.parse(String(submissions[0]?.[1]?.body))).toMatchObject({
      recreateFromRunId: 'run-video-failed',
    });
    expect(JSON.parse(String(submissions[1]?.[1]?.body))).toMatchObject({
      recreateFromRunId: 'run-video-failed',
      confirmIdenticalSubmission: true,
    });
  });

  it('完全相同的状态未知视频取消确认后不创建新 Run', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-h3')], edges: [] };
    projectRuns = [videoRunRecord({ errorCode: 'VIDEO_SUBMISSION_UNKNOWN' })];
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/nodes/video-node/runs' && init?.method === 'POST')
        return Promise.resolve(
          json(
            {
              code: 'IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED',
              error: '需要确认完全相同的状态未知请求',
              previousRunId: 'run-video-failed',
            },
            409,
          ),
        );
      return api(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    let recreation!: Promise<void>;
    act(() => {
      recreation = view.canvas!.onRetryNode('video-node') as Promise<void>;
    });
    const dialog = await screen.findByRole('dialog', { name: '确认创建新视频' });
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await act(async () => recreation);
    const submissions = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).endsWith('/v1/nodes/video-node/runs'),
    );
    expect(submissions).toHaveLength(1);
    expect(JSON.parse(String(submissions[0]?.[1]?.body))).not.toHaveProperty(
      'confirmIdenticalSubmission',
    );
    expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed');
  });

  it('失败视频节点只通过原 Run 获取资源，轮询期间同节点不重复请求或创建新运行', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-new')], edges: [] };
    const previousRun = videoRunRecord({ platformJobId: 'platform-original' });
    projectRuns = [previousRun];
    const recover = pendingResponse();
    const poll = pendingResponse();
    const originalApi = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/runs/' + previousRun.id + '/recover' && init?.method === 'POST')
        return recover.promise;
      if (path === '/v1/runs/' + previousRun.id && (!init?.method || init.method === 'GET'))
        return poll.promise;
      return originalApi(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    let recovery!: Promise<void>;
    act(() => {
      recovery = view.canvas!.onRecoverNode!('video-node') as Promise<void>;
    });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url).endsWith('/v1/runs/run-video-failed/recover') && init?.method === 'POST',
        ),
      ).toHaveLength(1),
    );
    await expect(view.canvas!.onRecoverNode!('video-node')).rejects.toThrow('该节点正在处理任务');
    const recoverRequest = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/v1/runs/run-video-failed/recover'),
    );
    expect(JSON.parse(String(recoverRequest?.[1]?.body))).toEqual({ retrieveOnly: true });

    const queuedRun = videoRunRecord({
      status: 'queued',
      progress: 0,
      error: undefined,
      updatedAt: '2026-09-25T00:02:00.000Z',
    });
    await act(async () => recover.resolve(json({ run: queuedRun }, 202)));
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('queued'));
    expect(view.canvas?.busyNodeIds?.has('video-node')).toBe(true);

    const assetResult = {
      assetId: 'recovered-video',
      version: 1,
      contentUrl: 'https://example.test/recovered.mp4',
      mimeType: 'video/mp4',
    };
    const succeededRun = videoRunRecord({
      status: 'succeeded',
      progress: 100,
      error: undefined,
      updatedAt: '2026-09-25T00:03:00.000Z',
      result: {
        provider: 'newapi',
        summary: '原任务资源已归档',
        targetNodeId: 'video-node',
        mediaType: 'video',
        inputCount: 0,
        asset: assetResult,
      },
    });
    await act(async () => poll.resolve(json({ run: succeededRun })));
    await act(async () => await recovery);
    expect(view.canvas?.nodes[0]?.data).toMatchObject({
      runStatus: 'succeeded',
      resultAsset: assetResult,
    });
    expect(view.canvas?.busyNodeIds?.has('video-node')).toBe(false);
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          init?.method === 'POST' && String(url).includes('/v1/nodes/video-node/runs'),
      ),
    ).toHaveLength(0);
  });

  it('无原 Run 时明确拒绝获取', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-new')], edges: [] };
    await renderCanvas(0);
    await expect(view.canvas!.onRecoverNode!('video-node')).rejects.toThrow(
      '没有可获取资源的运行记录',
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/recover'))).toBe(false);
  });

  it.each([
    ['图片失败', imageNode('image-node', 'image-new'), runRecord({})],
    ['视频取消', videoNode('video-node', 'video-new'), videoRunRecord({ status: 'cancelled' })],
    [
      '视频成功但无产物',
      videoNode('video-node', 'video-new'),
      videoRunRecord({ status: 'succeeded' }),
    ],
  ])('%s时回调不发起只读获取', async (_label, node, run) => {
    canvas = { revision: 1, nodes: [node], edges: [] };
    projectRuns = [run];
    await renderCanvas(node.data.mediaType === 'image' ? 1 : 0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe(run.status));
    await expect(view.canvas!.onRecoverNode!(node.id)).rejects.toThrow(
      '仅有上游任务 ID 的失败视频可查询原资源',
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/recover'))).toBe(false);
  });

  it('轮询响应来自其他 Run 时不覆盖节点结果', async () => {
    canvas = { revision: 1, nodes: [videoNode('video-node', 'video-new')], edges: [] };
    const previousRun = videoRunRecord({ platformJobId: 'platform-original' });
    projectRuns = [previousRun];
    const poll = pendingResponse();
    const originalApi = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/runs/' + previousRun.id + '/recover' && init?.method === 'POST')
        return Promise.resolve(
          json(
            {
              run: videoRunRecord({
                status: 'queued',
                progress: 0,
                updatedAt: '2026-09-25T00:02:00.000Z',
              }),
            },
            202,
          ),
        );
      if (path === '/v1/runs/' + previousRun.id && (!init?.method || init.method === 'GET'))
        return poll.promise;
      return originalApi(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('failed'));

    let recovery!: Promise<void>;
    act(() => {
      recovery = view.canvas!.onRecoverNode!('video-node') as Promise<void>;
    });
    const outcome = recovery.then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitFor(() => expect(view.canvas?.nodes[0]?.data.runStatus).toBe('queued'));
    await act(async () =>
      poll.resolve(json({ run: videoRunRecord({ id: 'other-run', status: 'succeeded' }) })),
    );
    await expect(outcome).resolves.toMatchObject({ message: '运行状态响应与原任务不一致' });
    expect(view.canvas?.nodes[0]?.data.runStatus).toBe('queued');
    expect(view.canvas?.nodes[0]?.data.resultAsset).toBeUndefined();
  });

  it('新建项目保留必填校验、取消和创建失败后的草稿', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '打开项目集合' }));
    await user.click(await screen.findByRole('menuitem', { name: '新建' }));
    const dialog = await screen.findByRole('dialog', { name: '新建项目' });
    const name = within(dialog).getByRole('textbox', { name: '项目名称' });
    await user.clear(name);
    await user.click(within(dialog).getByRole('button', { name: '创建项目' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请输入项目名称');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    await user.type(name, ' 新的项目 ');
    createFailure = '创建请求失败';
    await user.click(within(dialog).getByRole('button', { name: '创建项目' }));
    await screen.findByText('创建请求失败');
    expect(name).toHaveValue(' 新的项目 ');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '新建项目' })).not.toBeInTheDocument(),
    );
    expect(window.location.pathname).toBe('/projects/' + project.id);
  });

  it('清空画布取消不改变节点，确认后可一次撤销恢复', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    let dialog = await screen.findByRole('dialog', { name: '清空画布' });
    expect(dialog).toHaveTextContent('2 个节点');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(view.canvas?.nodes).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    dialog = await screen.findByRole('dialog', { name: '清空画布' });
    await user.click(within(dialog).getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(view.canvas?.nodes).toHaveLength(0));
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    await waitFor(() =>
      expect(view.canvas?.nodes.map((node) => node.id)).toEqual(['empty-one', 'empty-two']),
    );
  });

  it('空节点确认等待期间新填写的提示词保留，范围缩小时再次确认', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空空节点' }));
    let dialog = await screen.findByRole('dialog', { name: '清空空节点' });
    fillNode('empty-one', '等待期间写入的内容');
    await user.click(within(dialog).getByRole('button', { name: '确认清理' }));
    dialog = await changedConfirmation('节点');
    expect(view.canvas?.nodes).toHaveLength(2);
    expect(dialog).toHaveTextContent('1 个空节点');
    await user.click(within(dialog).getByRole('button', { name: '确认清理' }));
    await waitFor(() => expect(view.canvas?.nodes.map((node) => node.id)).toEqual(['empty-one']));
    expect(view.canvas?.nodes[0]?.data.prompt).toBe('等待期间写入的内容');
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    await waitFor(() => expect(view.canvas?.nodes).toHaveLength(2));
    expect(view.canvas?.nodes[0]?.data.prompt).toBe('等待期间写入的内容');
  });

  it('资源重命名取消或空值不写请求，失败保留草稿并允许重试', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
    let dialog = await screen.findByRole('dialog', { name: '重命名资源' });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(renameRequests()).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
    dialog = await screen.findByRole('dialog', { name: '重命名资源' });
    const input = within(dialog).getByRole('textbox', { name: '资源名称' });
    await user.clear(input);
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('请输入资源名称');
    expect(renameRequests()).toHaveLength(0);
    await user.type(input, ' 新资源 ');
    renameFailure = '测试保存失败';
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    await within(dialog).findByText('测试保存失败');
    expect(input).toHaveValue(' 新资源 ');
    renameFailure = null;
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重命名资源' })).not.toBeInTheDocument(),
    );
    expect(JSON.parse(String(renameRequests().at(-1)?.[1]?.body))).toEqual({ name: '新资源' });
    expect(screen.getByRole('button', { name: '重命名 新资源' })).toBeInTheDocument();
  });

  it('空节点范围再次确认时取消，内容与节点保持最新状态', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空空节点' }));
    const dialog = await screen.findByRole('dialog', { name: '清空空节点' });
    fillNode('empty-one', '保留内容');
    await user.click(within(dialog).getByRole('button', { name: '确认清理' }));
    const updated = await changedConfirmation('节点');
    expect(updated).toHaveTextContent('1 个空节点');
    await user.click(within(updated).getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '清空空节点' })).not.toBeInTheDocument(),
    );
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['empty-one', 'empty-two']);
    expect(view.canvas!.nodes[0].data.prompt).toBe('保留内容');
    // 取消没有写入一笔重复历史：撤销直接回到异步填入内容前。
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    expect(view.canvas!.nodes[0].data.prompt).toBeUndefined();
  });

  it('所有空节点在等待期间失效时不删除，也不新增清理历史', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空空节点' }));
    const dialog = await screen.findByRole('dialog', { name: '清空空节点' });
    fillNode('empty-one', '第一份内容');
    fillNode('empty-two', '第二份内容');
    await user.click(within(dialog).getByRole('button', { name: '确认清理' }));
    await screen.findByText(/当前有 0 个可清理的空节点，未移除任何内容/);
    expect(view.canvas!.nodes).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    expect(view.canvas!.nodes[0].data.prompt).toBe('第一份内容');
    expect(view.canvas!.nodes[1].data.prompt).toBeUndefined();
  });

  it('等待期间新增的空节点不纳入既定清理范围，重复操作不增加确认窗', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空空节点' }));
    const dialog = await screen.findByRole('dialog', { name: '清空空节点' });
    act(() => {
      view.canvas!.onClearEmptyNodes!();
      view.canvas!.onClearCanvas!();
      const node = view.canvas!.nodes[0];
      view.canvas!.onNodesChange([
        { type: 'add', item: { ...node, id: 'late-empty', data: { ...node.data } } },
      ]);
    });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(view.canvas!.nodes).toHaveLength(3);
    await user.click(within(dialog).getByRole('button', { name: '确认清理' }));
    await waitFor(() => expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['late-empty']));
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual([
      'empty-one',
      'empty-two',
      'late-empty',
    ]);
  });

  it('全画布即使节点数量不变，身份变化也重新确认并按最新快照撤销', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    const dialog = await screen.findByRole('dialog', { name: '清空画布' });
    act(() => {
      const node = view.canvas!.nodes[0];
      view.canvas!.onNodesChange([
        {
          type: 'replace',
          id: node.id,
          item: { ...node, id: 'replacement', data: { ...node.data, prompt: '最新内容' } },
        },
      ]);
    });
    await user.click(within(dialog).getByRole('button', { name: '确认清空' }));
    const updated = await changedConfirmation('画布');
    expect(updated).toHaveTextContent('2 个节点');
    expect(view.canvas!.nodes).toHaveLength(2);
    await user.click(within(updated).getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    await user.click(screen.getByRole('button', { name: '测试撤销' }));
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['replacement', 'empty-two']);
    expect(view.canvas!.nodes[0].data.prompt).toBe('最新内容');
  });

  it('清空确认等待期间开始运行时保留整张画布，不写入删除历史', async () => {
    let emit: Parameters<typeof auth.openAuthEventStream>[1] | undefined;
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    const dialog = await screen.findByRole('dialog', { name: '清空画布' });
    act(() =>
      emit!(
        'run.updated',
        JSON.stringify(runRecord({ targetNodeId: 'empty-one', status: 'running' })),
      ),
    );
    await user.click(within(dialog).getByRole('button', { name: '确认清空' }));
    await screen.findByText(/正在运行或保存，暂不能清空画布/);
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['empty-one', 'empty-two']);
    expect(view.canvas!.canUndo).toBe(false);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('确认等待期间切换项目，旧窗口和清理操作不进入新画布', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    await screen.findByRole('dialog', { name: '清空画布' });
    canvas = { revision: 1, nodes: [emptyNode('new-project-node')], edges: [] };
    act(() => {
      window.history.pushState(null, '', '/projects/' + secondProject.id);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() =>
      expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['new-project-node']),
    );
    expect(screen.queryByRole('dialog', { name: '清空画布' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '测试清空画布' }));
    const current = await screen.findByRole('dialog', { name: '清空画布' });
    expect(current).toHaveTextContent('1 个节点');
    await user.click(within(current).getByRole('button', { name: '取消' }));
    expect(view.canvas!.nodes.map((node) => node.id)).toEqual(['new-project-node']);
  });

  it('切换前保存未完成时从历史进入别处，旧回执不能把用户带回原定目标', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const save = pendingResponse();
    let body: CanvasDocument | undefined;
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        body = JSON.parse(String(init.body));
        signal = init.signal;
        return save.promise;
      }
      return api(input, init);
    });
    fillNode('empty-one', '待保存的本地编辑');
    await user.click(screen.getByRole('button', { name: '打开项目集合' }));
    await user.click(await screen.findByRole('menuitem', { name: /第二个项目/ }));
    await waitFor(() => expect(body).toBeDefined());
    act(() => {
      window.history.pushState(null, '', '/workspace');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(screen.queryByRole('region', { name: '测试画布' })).toBeNull());
    expect(signal?.aborted).toBe(false);
    await act(async () => save.resolve(json({ canvas: { ...body, revision: 2 } })));
    expect(window.location.pathname).toBe('/workspace');
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith('/projects/' + secondProject.id)),
    ).toBe(false);
  });

  it('项目菜单等待保存超时后留在当前项目，迟到成功不能导航也不取消原写入', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const pending = pendingResponse();
    let signal: AbortSignal | null | undefined;
    let body: CanvasDocument | undefined;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        signal = init.signal;
        body = JSON.parse(String(init.body));
        return pending.promise;
      }
      return api(input, init);
    });
    fireEvent.click(screen.getByRole('button', { name: '打开项目集合' }));
    const target = await screen.findByRole('menuitem', { name: /第二个项目/ });
    vi.useFakeTimers();
    try {
      fillNode('empty-one', '慢保存期间的更改');
      fireEvent.click(target);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByText(/保存尚未确认，已留在当前项目/)).toBeVisible();
      expect(signal?.aborted).toBe(false);
      await act(async () => pending.resolve(json({ canvas: { ...body, revision: 2 } })));
      expect(screen.getByRole('status', { name: '已保存到项目' })).toBeVisible();
      expect(window.location.pathname).toBe('/projects/' + project.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('项目菜单保存失败不跳转，重试成功后才加载目标项目', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    saveFailure = '画布保存失败测试';
    fillNode('empty-one', '需要保存的项目草稿');
    await user.click(screen.getByRole('button', { name: '打开项目集合' }));
    await user.click(await screen.findByRole('menuitem', { name: /第二个项目/ }));
    await screen.findByText('画布保存失败测试');
    expect(window.location.pathname).toBe('/projects/' + project.id);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).endsWith('/v1/projects/' + secondProject.id),
      ),
    ).toBe(false);
    saveFailure = null;
    await user.click(screen.getByRole('menuitem', { name: /第二个项目/ }));
    await waitFor(() => expect(window.location.pathname).toBe('/projects/' + secondProject.id));
    const saveIndex = fetchMock.mock.calls.findIndex(
      ([url, init]) => String(url).endsWith('/canvas') && init?.method === 'PATCH',
    );
    await waitFor(() => {
      const nextIndex = fetchMock.mock.calls.findIndex(([url]) =>
        String(url).endsWith('/v1/projects/' + secondProject.id),
      );
      expect(nextIndex).toBeGreaterThan(saveIndex);
    });
  });

  it.each([
    ['workflow', '导出工作流 JSON', 'application/json'],
    ['results', '导出结果 ZIP', 'application/zip'],
  ])('导出菜单 %s 先保存后下载，保存失败不会导出', async (kind, label, accept) => {
    const user = userEvent.setup();
    await renderCanvas();
    const accountTrigger = screen.getByRole('button', { name: '账户菜单' });
    saveFailure = '保存失败禁止导出';
    fillNode('empty-one', '需要保存的导出草稿');
    await user.hover(accountTrigger);
    await user.click(await screen.findByRole('menuitem', { name: label }));
    await screen.findByText('保存失败禁止导出');
    expect(exports.downloadProjectExport).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/export/'))).toBe(false);
    saveFailure = null;
    fetchMock.mockClear();
    await user.hover(accountTrigger);
    await user.click(await screen.findByRole('menuitem', { name: label }));
    await waitFor(() => expect(exports.downloadProjectExport).toHaveBeenCalledTimes(1));
    const saveIndex = fetchMock.mock.calls.findIndex(
      ([url, init]) => String(url).endsWith('/canvas') && init?.method === 'PATCH',
    );
    const exportIndex = fetchMock.mock.calls.findIndex(([url]) =>
      String(url).endsWith('/export/' + kind),
    );
    expect(saveIndex).toBeGreaterThanOrEqual(0);
    expect(exportIndex).toBeGreaterThan(saveIndex);
    expect(new Headers(fetchMock.mock.calls[exportIndex][1]?.headers).get('accept')).toBe(accept);
  });

  it.each(['新建项目', '重命名资源'])(
    '%s 的 IME Enter/Escape 不误提交或关闭，普通 Escape 可取消',
    async (title) => {
      const user = userEvent.setup();
      if (title === '新建项目') {
        // 两个入口共用同一表单；工作台入口不受测试环境 Dropdown 重复 ID 干扰。
        window.history.replaceState(null, '', '/workspace');
        render(<App />);
        const create = await screen.findByRole('button', { name: '新建项目' });
        await waitFor(() => expect(create).toBeEnabled());
        await user.click(create);
      } else {
        await renderCanvas();
        await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
      }
      const dialog = await screen.findByRole('dialog', { name: title });
      const input = within(dialog).getByRole('textbox');
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: '中文输入' } });
      fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, isComposing: true });
      fireEvent.keyDown(input, { key: 'Escape', keyCode: 27, isComposing: true });
      expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
      expect(renameRequests()).toHaveLength(0);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
      fireEvent.compositionEnd(input, { data: '中文输入' });
      // 库在 compositionend 后保护 200ms，越过冷却期再验证一次独立的 Escape。
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 201);
      fireEvent.keyDown(input, { key: 'Escape', keyCode: 27 });
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument(),
      );
    },
  );

  it('资源名称未改变时关闭弹窗且不发送 PATCH', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
    const dialog = await screen.findByRole('dialog', { name: '重命名资源' });
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重命名资源' })).not.toBeInTheDocument(),
    );
    expect(renameRequests()).toHaveLength(0);
  });
  it('新建项目保存旧画布并提交修剪后的名称，等待期间不关闭或重复创建', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    fillNode('empty-one', '创建前的工作草稿');
    const api = fetchMock.getMockImplementation()!;
    let finishCreate: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/projects') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          finishCreate = resolve;
        });
      }
      return api(input, init);
    });
    await user.click(screen.getByRole('button', { name: '打开项目集合' }));
    await user.click(await screen.findByRole('menuitem', { name: '新建' }));
    const dialog = await screen.findByRole('dialog', { name: '新建项目' });
    const input = within(dialog).getByRole('textbox', { name: '项目名称' });
    await user.clear(input);
    await user.type(input, ' 新的工作流 ');
    await user.click(within(dialog).getByRole('button', { name: '创建项目' }));
    await waitFor(() => expect(finishCreate).toBeDefined());
    expect(within(dialog).getByRole('button', { name: '创建中' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 27 });
    fireEvent.submit(input.closest('form')!);
    expect(dialog).toBeInTheDocument();
    const creates = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(JSON.parse(String(creates[0][1]?.body))).toEqual({ name: '新的工作流' });
    const saved = fetchMock.mock.calls.findIndex(
      ([url, init]) => String(url).endsWith('/canvas') && init?.method === 'PATCH',
    );
    const created = fetchMock.mock.calls.findIndex(([, init]) => init?.method === 'POST');
    expect(saved).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(saved);
    await act(async () =>
      finishCreate!(json({ project: { ...secondProject, name: '新的工作流' } })),
    );
    await waitFor(() => expect(window.location.pathname).toBe('/projects/' + secondProject.id));
    expect(screen.queryByRole('dialog', { name: '新建项目' })).not.toBeInTheDocument();
  });

  it('资源重命名请求未完成时禁止关闭和重复提交', async () => {
    const user = userEvent.setup();
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let finishRename: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/assets/' + asset.id) && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => {
          finishRename = resolve;
        });
      }
      return api(input, init);
    });
    await user.click(screen.getByRole('button', { name: '重命名 原资源名称' }));
    const dialog = await screen.findByRole('dialog', { name: '重命名资源' });
    const input = within(dialog).getByRole('textbox', { name: '资源名称' });
    await user.clear(input);
    await user.type(input, '等待保存的名称');
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() => expect(finishRename).toBeDefined());
    expect(within(dialog).getByRole('button', { name: '保存中' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled();
    expect(input).toBeDisabled();
    fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 27 });
    fireEvent.submit(input.closest('form')!);
    expect(dialog).toBeInTheDocument();
    expect(renameRequests()).toHaveLength(1);
    resourceAssets = [{ ...asset, name: '等待保存的名称' }];
    await act(async () => finishRename!(json({ asset: resourceAssets[0] })));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重命名资源' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: '重命名 等待保存的名称' })).toBeInTheDocument();
  });
});

describe('App 复刻节点创建', () => {
  it('空复刻草稿不继承普通视频参数，普通视频创建仍沿用最近参数', async () => {
    const node = videoNode('ordinary-video', 'video-model');
    node.data.parameters = {
      duration: 15,
      resolution: '1080p',
      aspectRatio: '16:9',
      providerOption: 'preserve',
    };
    canvas.nodes = [node];
    await renderCanvas(0);

    act(() => view.canvas!.onAddGenerateNode('video'));
    expect(view.canvas!.nodes).toHaveLength(2);
    expect(view.canvas!.nodes[1].data.parameters).toEqual(node.data.parameters);
    expect(view.canvas!.nodes[1].data.videoMode).toBe('omni_reference');

    await act(async () => view.canvas!.onRecreateVideo!());
    expect(view.canvas!.nodes).toHaveLength(3);
    expect(view.canvas!.nodes[2].data).toMatchObject({
      mediaType: 'video',
      mode: 'generate',
      videoMode: 'omni_reference',
      videoRecreationDraft: true,
      generationCount: 1,
      modelAlias: 'video-model',
      parameters: {},
    });
    expect(view.canvas!.nodes[2].data.parameters).toEqual({});
    expect(view.canvas!.nodes[0].data.parameters).toEqual(node.data.parameters);
    expect(view.canvas!.nodes[1].data.parameters).toEqual(node.data.parameters);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });
});

describe('App 复刻节点结果回显', () => {
  it.each([
    { origin: '实时完成', media: '图片', mimeType: 'image/png', restore: false },
    { origin: '实时完成', media: '视频', mimeType: 'video/mp4', restore: false },
    { origin: '历史恢复', media: '图片', mimeType: 'image/png', restore: true },
    { origin: '历史恢复', media: '视频', mimeType: 'video/mp4', restore: true },
  ])(
    '$origin的$media结果保留在原复刻节点，不改变类型、配置或尺寸',
    async ({ mimeType, restore }) => {
      const node = videoNode('recreation-node', 'video-model');
      node.width = 400;
      node.height = 266;
      node.data.videoRecreation = {
        version: 1,
        source: { assetId: 'clip', assetVersion: 2, name: '参考视频' },
        bindings: [],
      };
      canvas = { revision: 1, nodes: [node], edges: [] };
      const resultAsset = { assetId: 'recreation-result', version: 3, mimeType };
      const result: RunRecord['result'] = {
        summary: '复刻结果已归档',
        mediaType: mimeType.startsWith('image/') ? 'image' : 'video',
        targetNodeId: node.id,
        provider: 'newapi',
        inputCount: 1,
        asset: resultAsset,
      };
      const run = runRecord({
        id: 'recreation-run',
        targetNodeId: node.id,
        status: restore ? 'succeeded' : 'running',
        progress: restore ? 100 : 20,
        error: undefined,
        modelAlias: node.data.modelAlias!,
        snapshot: {
          projectId: project.id,
          canvasRevision: canvas.revision,
          targetNodeId: node.id,
          modelAlias: node.data.modelAlias!,
          parameters: {},
          submittedAt: project.createdAt,
          nodes: structuredClone(canvas.nodes),
          edges: [],
          inputs: [],
        },
        ...(restore ? { result } : {}),
      });
      projectRuns = [run];
      let emit: ((event: string, data: string) => void) | undefined;
      vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
        emit = onEvent;
      });
      await renderCanvas(0);
      await waitFor(() => expect(view.canvas!.nodes[0].data.runStatus).toBe(run.status));

      if (!restore) {
        await waitFor(() => expect(emit).toBeDefined());
        const { snapshot: _snapshot, ...publicRun } = run;
        act(() =>
          emit!(
            'run.updated',
            JSON.stringify({
              ...publicRun,
              status: 'succeeded',
              progress: 100,
              updatedAt: '2026-09-25T00:02:00.000Z',
              result,
            }),
          ),
        );
      }

      await waitFor(() => expect(view.canvas!.nodes[0].data.resultAsset).toEqual(resultAsset));
      expect(view.canvas!.nodes).toHaveLength(1);
      expect(view.canvas!.nodes[0]).toMatchObject({
        id: node.id,
        width: 400,
        height: 266,
        data: {
          mediaType: 'video',
          runStatus: 'succeeded',
          videoRecreation: node.data.videoRecreation,
          resultAsset,
        },
      });
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) => init?.method === 'POST' && String(url).includes('/runs'),
        ),
      ).toHaveLength(0);
    },
  );
});

describe('App 节点参数提交', () => {
  it('新建图片节点不因旧节点参数冲突失败，并保留旧节点参数', async () => {
    const node = imageNode('image-node', 'image-model');
    node.data.parameters = { quality: '4k', aspectRatio: '9:16', size: '1024x1024' };
    canvas.nodes = [node];
    await renderCanvas(1);
    act(() => view.canvas!.onAddGenerateNode('image'));
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(2));
    expect(view.canvas!.nodes.find((entry) => entry.id === node.id)?.data.parameters).toEqual(
      node.data.parameters,
    );
    expect(canvas.nodes).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it.each(['sameNode', 'newNode'] as const)(
    '未知音色在 %s 入口保留历史值（新节点仅建草稿不提交）',
    async (target) => {
      const node: CanvasDocument['nodes'][number] = {
        ...emptyNode('image-node'),
        type: 'audio',
        data: {
          label: '历史音色',
          mediaType: 'audio',
          mode: 'generate',
          modelAlias: 'test-tts',
          prompt: 'Read the sample.',
          assetId: 'existing-audio',
          contentUrl: '/v1/assets/existing-audio/content',
          parameters: { voice: 'custom voice', response_format: 'wav' },
        },
      };
      canvas.nodes = [node];
      await renderCanvas(0);
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!, target));
      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(String(url)),
      );
      if (target === 'sameNode') {
        expect(requests).toHaveLength(1);
        const [url, init] = requests[0]!;
        expect(String(url)).toContain(`/v1/nodes/${node.id}/runs`);
        expect(JSON.parse(String(init?.body))).toMatchObject({
          projectId: project.id,
          modelAlias: 'test-tts',
          parameters: {
            voice: 'custom voice',
            response_format: 'wav',
            prompt: 'Read the sample.',
          },
        });
      } else {
        expect(requests).toHaveLength(0);
        const child = view.canvas!.nodes.find((entry) => entry.id !== node.id);
        expect(child?.data.parameters).toEqual(node.data.parameters);
        expect(child?.data.prompt).toBe('Read the sample.');
      }
      expect(view.canvas!.nodes).toHaveLength(target === 'sameNode' ? 1 : 2);
      expect(view.canvas!.nodes.find((entry) => entry.id === node.id)?.data.parameters).toEqual(
        node.data.parameters,
      );
    },
  );

  it.each(['sameNode', 'newNode'] as const)(
    '图片尺寸参数冲突时 %s 入口保留原值（新节点仅建草稿不提交）',
    async (target) => {
      const node = imageNode('image-node', 'image-model');
      node.data = {
        ...node.data,
        prompt: 'Change the lighting.',
        assetId: asset.id,
        contentUrl: asset.contentUrl,
        parameters: { quality: '4k', aspectRatio: '9:16', size: '1024x1024' },
      };
      canvas.nodes = [node];
      await renderCanvas(0);
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!, target));
      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(String(url)),
      );
      if (target === 'sameNode') {
        expect(requests).toHaveLength(1);
        expect(JSON.parse(String(requests[0]![1]!.body))).toMatchObject({
          projectId: project.id,
          modelAlias: 'image-model',
          parameters: { size: '1024x1024', prompt: 'Change the lighting.' },
        });
      } else {
        expect(requests).toHaveLength(0);
        const child = view.canvas!.nodes.find((entry) => entry.id !== node.id);
        expect(child?.data.parameters).toEqual({ size: '1024x1024' });
        expect(child?.data.prompt).toBe('Change the lighting.');
      }
      expect(view.canvas!.nodes).toHaveLength(target === 'sameNode' ? 1 : 2);
      expect(view.canvas!.nodes.find((entry) => entry.id === node.id)?.data.parameters).toEqual(
        node.data.parameters,
      );
    },
  );

  it.each(['sameNode', 'newNode'] as const)(
    '未知图片模型的尺寸在 %s 入口保留原值（新节点仅建草稿不提交）',
    async (target) => {
      const node = imageNode('image-node', 'gpt-image-2.5-sunburst');
      node.data = {
        ...node.data,
        prompt: 'Change the lighting.',
        assetId: asset.id,
        contentUrl: asset.contentUrl,
        parameters: { quality: '4k', aspectRatio: '1:1' },
      };
      canvas.nodes = [node];
      await renderCanvas(0);
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!, target));
      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(String(url)),
      );
      if (target === 'sameNode') {
        expect(requests).toHaveLength(1);
        expect(JSON.parse(String(requests[0]![1]!.body))).toMatchObject({
          projectId: project.id,
          modelAlias: 'gpt-image-2.5-sunburst',
          parameters: { size: '3840x3840', prompt: 'Change the lighting.' },
        });
      } else {
        expect(requests).toHaveLength(0);
        const child = view.canvas!.nodes.find((entry) => entry.id !== node.id);
        expect(child?.data.parameters).toEqual({ size: '3840x3840' });
        expect(child?.data.prompt).toBe('Change the lighting.');
      }
      expect(view.canvas!.nodes).toHaveLength(target === 'sameNode' ? 1 : 2);
      expect(view.canvas!.nodes.find((entry) => entry.id === node.id)?.data.parameters).toEqual(
        node.data.parameters,
      );
    },
  );

  it.each([
    [
      'image',
      { quality: 'standard', aspectRatio: '1:1' },
      { quality: 'standard', aspectRatio: '1:1' },
    ],
    ['image', { quality: '2k', aspectRatio: '16:9' }, { size: '2048x1152' }],
    ['image', { quality: '3k', aspectRatio: '4:3' }, { size: '3072x2304' }],
    ['image', { quality: '4k', aspectRatio: '9:16' }, { size: '2160x3840' }],
    ['image', { quality: '4k', aspectRatio: '21:9', size: '3840x1648' }, { size: '3840x1648' }],
    ['image', { size: '2160x3840', quality: 'high' }, { size: '2160x3840', quality: 'high' }],
    [
      'video',
      { resolution: '1080p', aspectRatio: '9:16', duration: 10 },
      { resolution: '1080p', aspectRatio: '9:16', duration: 10 },
    ],
    [
      'audio',
      { voice: 'alloy', response_format: 'wav', speed: 1.25 },
      { voice: 'alloy', response_format: 'wav', speed: 1.25 },
    ],
    [
      'text',
      { temperature: 0.7, max_tokens: 512, top_p: 0.9 },
      { temperature: 0.7, max_tokens: 512, top_p: 0.9 },
    ],
  ] as const)(
    '%s 节点保留保存参数，图片提交使用完整 size：%j',
    async (mediaType, parameters, expected) => {
      const node: CanvasDocument['nodes'][number] = {
        ...emptyNode('image-node'),
        type: mediaType,
        data: {
          label: '参数提交测试',
          mediaType,
          mode: 'generate',
          modelAlias: 'exact-model-alias',
          credentialId: 'synthetic-parameter-credential',
          prompt: 'Describe the sample.',
          inferenceStrength: 'medium',
          parameters: { providerOption: 'preserved' },
        },
      };
      canvas.nodes = [node];
      currentRun = runRecord({ status: 'succeeded', error: undefined });
      await renderCanvas(0);
      const savedParameters = { ...parameters, providerOption: 'preserved' };
      act(() => view.canvas!.onParametersChange!(savedParameters, node.id));
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!));

      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && String(url).endsWith('/nodes/image-node/runs'),
      );
      expect(requests).toHaveLength(1);
      expect(JSON.parse(String(requests[0]![1]!.body))).toEqual({
        projectId: project.id,
        canvasRevision: canvas.revision,
        idempotencyKey: expect.stringMatching(/^canvas:operation-.+:0$/),
        modelAlias: 'exact-model-alias',
        credentialId: 'synthetic-parameter-credential',
        parameters: {
          ...expected,
          providerOption: 'preserved',
          prompt: 'Describe the sample.',
          inferenceStrength: 'medium',
        },
      });
      expect(canvas.nodes[0]!.data.parameters).toEqual(savedParameters);
    },
  );

  it('拖动并修改图片参数后，旧运行入口按最新位置分叉并保存完整竖屏 size', async () => {
    const node = imageNode('image-node', 'exact-image-model', 'synthetic-image-credential');
    node.data = {
      ...node.data,
      prompt: 'Change the lighting.',
      assetId: asset.id,
      contentUrl: asset.contentUrl,
      parameters: {
        quality: '1k',
        aspectRatio: '9:16',
        providerOption: 'preserved',
      },
    };
    canvas.nodes = [node];

    const api = fetchMock.getMockImplementation()!;
    const submitted: Array<{ nodeId: string; body: Record<string, unknown> }> = [];
    const runs = new Map<string, RunRecord>();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost:3000',
      );
      const pathMatch = /^\/v1\/nodes\/([^/]+)\/runs$/.exec(url.pathname);
      if (pathMatch && init?.method === 'POST' && pathMatch[1] !== node.id) {
        const nodeId = pathMatch[1]!;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const run = runRecord({
          id: 'run-' + nodeId,
          targetNodeId: nodeId,
          modelAlias: 'exact-image-model',
          status: 'succeeded',
          error: undefined,
        });
        submitted.push({ nodeId, body });
        runs.set(run.id, run);
        return json({ run }, 202);
      }
      const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(url.pathname);
      if (runMatch && runs.has(runMatch[1]!)) return json({ run: runs.get(runMatch[1]!) });
      return api(input, init);
    });

    await renderCanvas(0);
    const selectedNode = view.canvas!.nodes[0]!;
    const runFromCanvas = view.canvas!.onRunNode;
    const selectedParameters = {
      quality: '4k',
      aspectRatio: '9:16',
      providerOption: 'preserved',
    };
    act(() => view.canvas!.onParametersChange!(selectedParameters, selectedNode.id));
    const updatedNode = view.canvas!.nodes[0]!;
    expect(updatedNode.data.parameters).toEqual(selectedParameters);

    act(() =>
      view.canvas!.onNodesChange([
        { type: 'position', id: selectedNode.id, position: { x: 720, y: 480 }, dragging: false },
      ]),
    );
    const movedNode = view.canvas!.nodes.find((candidate) => candidate.id === node.id)!;
    expect(movedNode.position).toEqual({ x: 720, y: 480 });
    expect(view.canvas!.onRunNode).toBe(runFromCanvas);
    await act(async () => runFromCanvas(selectedNode, 'newNode'));

    const child = view.canvas!.nodes.find((candidate) => candidate.id !== node.id);
    expect(child).toBeDefined();
    expect(child!.position.x).toBeGreaterThan(720);
    expect(movedNode.height).toBeGreaterThan(0);
    expect(child!.height).toBeGreaterThan(0);
    expect(child!.height).not.toBe(movedNode.height);
    expect(child!.position.y + child!.height! / 2).toBe(
      movedNode.position.y + movedNode.height! / 2,
    );
    expect(child!.data.modelAlias).toBe('exact-image-model');
    expect(child!.data.credentialId).toBe('synthetic-image-credential');
    expect(child!.data.parameters).toEqual({ size: '2160x3840', providerOption: 'preserved' });
    await waitFor(() => {
      expect(canvas.nodes.find((candidate) => candidate.id === node.id)?.position).toEqual({
        x: 720,
        y: 480,
      });
      expect(canvas.nodes.find((candidate) => candidate.id === child!.id)).toMatchObject({
        position: child!.position,
        data: { parameters: child!.data.parameters },
      });
    });
    expect(
      resolveImageOutputParameters(child!.data.parameters ?? {}, child!.data.modelAlias),
    ).toEqual(
      expect.objectContaining({
        width: 2160,
        height: 3840,
        size: '2160x3840',
      }),
    );
    expect(submitted).toHaveLength(0);
    expect(child!.data.prompt).toBe('Change the lighting.');
  });

  it.each([undefined, 'low'] as const)(
    '文字节点提交不为未设置的推理强度补 high，保留旧参数中的 %s',
    async (legacyInferenceStrength) => {
      const parameters = {
        max_tokens: 256,
        ...(legacyInferenceStrength ? { inferenceStrength: legacyInferenceStrength } : {}),
      };
      canvas.nodes = [
        {
          ...emptyNode('image-node'),
          data: {
            ...emptyNode('image-node').data,
            prompt: 'Summarize the sample.',
            modelAlias: 'text-model-without-reasoning-default',
            parameters,
          },
        },
      ];
      currentRun = runRecord({ status: 'succeeded', error: undefined });
      await renderCanvas(0);
      expect(view.canvas!.nodes[0]!.data.inferenceStrength).toBeUndefined();
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!));

      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && String(url).endsWith('/nodes/image-node/runs'),
      );
      expect(requests).toHaveLength(1);
      expect(JSON.parse(String(requests[0]![1]!.body)).parameters).toEqual({
        ...parameters,
        prompt: 'Summarize the sample.',
      });
      expect(view.canvas!.nodes[0]!.data.inferenceStrength).toBeUndefined();
    },
  );

  it.each([
    ['修改为 low', 'low'],
    ['修改为 high', 'high'],
    ['修改为 xhigh', 'xhigh'],
    ['修改为 max', 'max'],
    ['清除', ''],
  ] as const)(
    '%s 历史推理强度后，保存、提交与重新加载不残留冲突别名',
    async (_action, inferenceStrength) => {
      const node = emptyNode('legacy-inference-node');
      node.data = {
        ...node.data,
        modelAlias: 'exact-text-model',
        prompt: 'Summarize the sample.',
        parameters: {
          max_tokens: 256,
          inferenceStrength: 'high',
          reasoning_effort: 'high',
          providerOption: false,
          temperature: 0,
        },
      };
      canvas.nodes = [node];
      const rendered = await renderCanvas(0);
      act(() => view.canvas!.onInferenceStrengthChange(inferenceStrength, node.id));
      const editedNode = view.canvas!.nodes[0]!;
      const expectedParameters = { max_tokens: 256, providerOption: false, temperature: 0 };
      expect(editedNode.data.parameters).toEqual(expectedParameters);
      expect(editedNode.data.inferenceStrength).toBe(inferenceStrength || undefined);
      expect(node.data.parameters).toHaveProperty('reasoning_effort', 'high');
      await act(async () => view.canvas!.onRunNode(editedNode));

      const requests = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && String(url).endsWith(`/nodes/${node.id}/runs`),
      );
      expect(requests).toHaveLength(1);
      expect(JSON.parse(String(requests[0]![1]!.body))).toEqual({
        projectId: project.id,
        canvasRevision: canvas.revision,
        idempotencyKey: expect.stringMatching(/^canvas:operation-.+:0$/),
        modelAlias: 'exact-text-model',
        parameters: {
          ...expectedParameters,
          prompt: 'Summarize the sample.',
          ...(inferenceStrength ? { inferenceStrength } : {}),
        },
      });
      expect(canvas.nodes[0]!.data.parameters).toEqual(expectedParameters);
      expect(canvas.nodes[0]!.data.inferenceStrength).toBe(inferenceStrength || undefined);

      rendered.unmount();
      await renderCanvas(0);
      expect(view.canvas!.nodes[0]!.data.parameters).toEqual(expectedParameters);
      expect(view.canvas!.nodes[0]!.data.inferenceStrength).toBe(inferenceStrength || undefined);
    },
  );

  it.each([undefined, { max_tokens: 256 }] as const)(
    '修改推理强度不改写无别名的参数 %j',
    async (parameters) => {
      const node = emptyNode('clean-inference-node');
      node.data = {
        label: node.id,
        mediaType: 'text',
        mode: 'generate',
        prompt: 'Summarize the sample.',
        ...(parameters ? { parameters } : {}),
      };
      canvas.nodes = [node];
      await renderCanvas(0);
      const loadedParameters = view.canvas!.nodes[0]!.data.parameters;
      act(() => view.canvas!.onInferenceStrengthChange('low', node.id));
      expect(view.canvas!.nodes[0]!.data.parameters).toBe(loadedParameters);
      await act(async () => view.canvas!.onRunNode(view.canvas!.nodes[0]!));
      expect(canvas.nodes[0]!.data.parameters).toEqual(parameters);
      if (!parameters) expect(canvas.nodes[0]!.data).not.toHaveProperty('parameters');
    },
  );
});

describe('App 历史与共享保存快照', () => {
  /** 只读取合成项目的画布保存请求，不包含资源或真实 Provider 请求。 */
  function canvasRequests() {
    return fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/canvas') && init?.method === 'PATCH',
    );
  }

  it('撤销与重做不能移除活动节点，阻止时保留历史，结束后可继续执行', async () => {
    let emit: Parameters<typeof auth.openAuthEventStream>[1] | undefined;
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    await renderCanvas();
    const added = { ...view.canvas!.nodes[0], id: 'added' };
    act(() => view.canvas!.onNodesChange([{ type: 'add', item: added }]));
    const active = runRecord({ id: 'history-active', targetNodeId: 'added', status: 'running' });
    act(() => emit!('run.updated', JSON.stringify(active)));
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.id)).toContain('added');
    expect(view.canvas!.canUndo).toBe(true);
    expect(view.canvas!.canRedo).toBe(false);
    act(() => emit!('run.updated', JSON.stringify({ ...active, status: 'succeeded' })));
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.id)).not.toContain('added');
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.id)).toContain('added');

    await act(async () => view.canvas!.onDeleteNode?.('added'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(view.canvas!.nodes.map((node) => node.id)).not.toContain('added'));
    act(() => view.canvas!.onUndoCanvas?.());
    const nextActive = {
      ...active,
      id: 'history-next-active',
      createdAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z',
    };
    act(() => emit!('run.updated', JSON.stringify(nextActive)));
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.id)).toContain('added');
    expect(view.canvas!.canRedo).toBe(true);
    act(() => emit!('run.updated', JSON.stringify({ ...nextActive, status: 'cancelled' })));
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.id)).not.toContain('added');
  });

  it('长时间拖动不反复自动保存，松手后仍按 400ms 保存最新位置', async () => {
    await renderCanvas();
    const id = view.canvas!.nodes[0].id;
    vi.useFakeTimers();
    try {
      act(() => {
        view.canvas!.onNodeDragStart();
        view.canvas!.onNodesChange([
          { type: 'position', id, position: { x: 300, y: 180 }, dragging: true },
        ]);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(canvasRequests()).toHaveLength(0);
      act(() =>
        view.canvas!.onNodesChange([
          { type: 'position', id, position: { x: 420, y: 230 }, dragging: false },
        ]),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(399);
      });
      expect(canvasRequests()).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(canvasRequests()).toHaveLength(1);
      expect(JSON.parse(String(canvasRequests()[0][1]?.body)).nodes[0].position).toEqual({
        x: 420,
        y: 230,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('连续 resize 的位置/尺寸事件合并为一次历史，下一轮 resize 独立撤销', async () => {
    await renderCanvas();
    const initial = view.canvas!.nodes[0];
    const resize = (width: number) => {
      act(() => view.canvas!.onResizeStart?.(initial.id));
      for (let step = 0; step < 5; step++) {
        act(() =>
          view.canvas!.onNodesChange([
            { type: 'position', id: initial.id, position: { x: 90 - step, y: 80 - step } },
            {
              type: 'dimensions',
              id: initial.id,
              resizing: true,
              setAttributes: true,
              dimensions: { width: width - 4 + step, height: 350 },
            },
          ]),
        );
      }
      act(() => view.canvas!.onResizeNode(initial.id, width, 350));
      act(() =>
        view.canvas!.onNodesChange([
          {
            type: 'dimensions',
            id: initial.id,
            resizing: false,
            dimensions: { width, height: 350 },
          },
        ]),
      );
    };
    resize(400);
    resize(500);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes[0].width).toBe(400);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes[0]).toMatchObject({
      width: initial.width,
      height: initial.height,
      position: initial.position,
    });
    expect(view.canvas!.canUndo).toBe(false);
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes[0].width).toBe(400);
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes[0].width).toBe(500);
  });

  const linkedTextEdge = {
    id: 'ab',
    sourceNodeId: 'empty-one',
    targetNodeId: 'empty-two',
    sourceHandle: 'output:content',
    targetHandle: 'input:content',
    order: 0,
  };

  it('多选删除仅有连线的空节点无需确认，连线同删且可撤销还原', async () => {
    canvas.edges = [linkedTextEdge];
    await renderCanvas(1);
    const originalNodes = view.canvas!.nodes.map(({ id, position }) => ({ id, position }));
    const originalEdges = view.canvas!.edges;
    expect(originalNodes.map((node) => node.id)).toEqual(['empty-one', 'empty-two']);
    expect(originalEdges.map((edge) => edge.id)).toEqual([linkedTextEdge.id]);
    act(() =>
      view.canvas!.onNodesChange(
        originalNodes.map(({ id }) => ({ type: 'select', id, selected: true })),
      ),
    );

    fireEvent.keyDown(window, { key: 'Delete' });
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(view.canvas!.edges).toHaveLength(0);

    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.map(({ id, position }) => ({ id, position }))).toEqual(originalNodes);
    expect(view.canvas!.edges).toEqual(originalEdges);
  });

  it('多选拖动与删除恢复节点、连线和组成员，整组移动和解散也可撤销', async () => {
    // 给连线目标增加自身内容，让多选删除进入确认流程。
    canvas.nodes = canvas.nodes.map((node) =>
      node.id === 'empty-two' ? { ...node, data: { ...node.data, prompt: '测试保留内容' } } : node,
    );
    canvas.edges = [linkedTextEdge];
    canvas.groups = [
      {
        id: 'group-a',
        name: '组',
        position: { x: 0, y: 0 },
        width: 700,
        height: 500,
        nodeIds: ['empty-one', 'empty-two'],
      },
    ];
    await renderCanvas(1);
    act(() =>
      view.canvas!.onNodesChange(
        view.canvas!.nodes.map((node) => ({ type: 'select', id: node.id, selected: true })),
      ),
    );
    const positions = view.canvas!.nodes.map((node) => node.position);
    act(() => view.canvas!.onNodeDragStart());
    for (let step = 0; step < 4; step++) {
      act(() =>
        view.canvas!.onNodesChange(
          view.canvas!.nodes.map((node) => ({
            type: 'position',
            id: node.id,
            position: { x: 200 + step, y: 150 + step },
          })),
        ),
      );
    }
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.position)).toEqual(positions);
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes.map((node) => node.position)).toEqual([
      { x: 203, y: 153 },
      { x: 203, y: 153 },
    ]);
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(0));
    expect(view.canvas!.edges).toHaveLength(0);
    expect(view.canvas!.groups![0].nodeIds).toEqual([]);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes).toHaveLength(2);
    expect(view.canvas!.edges).toHaveLength(1);
    expect(view.canvas!.groups![0].nodeIds).toEqual(['empty-one', 'empty-two']);
    act(() => view.canvas!.onGroupInteractionStart?.('group-a', 'move'));
    expect(view.canvas!.nodes.every((node) => node.dragging)).toBe(true);
    act(() => view.canvas!.onTranslateGroup?.('group-a', { x: 30, y: 40 }));
    act(() => view.canvas!.onGroupInteractionEnd?.());
    expect(view.canvas!.nodes.some((node) => node.dragging)).toBe(false);
    expect(view.canvas!.edges).toHaveLength(1);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.groups![0].position).toEqual({ x: 0, y: 0 });
    act(() => view.canvas!.onDissolveGroup?.('group-a'));
    expect(view.canvas!.groups).toHaveLength(0);
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.groups).toHaveLength(1);
  });

  it('SSE 进度与结果不被撤销/重做回滚，运行时禁止删除，完成后删除可撤销', async () => {
    let emit: Parameters<typeof auth.openAuthEventStream>[1] | undefined;
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    await renderCanvas();
    fillNode('empty-one', '用户编辑');
    const running = runRecord({
      id: 'run-one',
      targetNodeId: 'empty-one',
      status: 'running',
      progress: 60,
      error: undefined,
    });
    act(() => emit!('run.updated', JSON.stringify(running)));
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes[0].data).toMatchObject({ runStatus: 'running', runProgress: 60 });
    expect(view.canvas!.nodes[0].data.prompt).toBeUndefined();
    act(() => view.canvas!.onRedoCanvas?.());
    expect(view.canvas!.nodes[0].data).toMatchObject({ prompt: '用户编辑', runProgress: 60 });
    act(() => view.canvas!.onNodesChange([{ type: 'remove', id: 'empty-one' }]));
    expect(view.canvas!.nodes.map((node) => node.id)).toContain('empty-one');
    const resultAsset = {
      assetId: 'synthetic-result',
      version: 1,
      contentUrl: '/synthetic/result',
    };
    expect(playCompletionSound).not.toHaveBeenCalled();
    const completed = JSON.stringify({
      ...running,
      status: 'succeeded',
      progress: 100,
      updatedAt: '2026-10-02T00:01:00Z',
      result: { asset: resultAsset },
    });
    act(() => emit!('run.updated', completed));
    act(() => emit!('run.updated', completed));
    expect(playCompletionSound).toHaveBeenCalledTimes(1);
    expect(playCompletionSound).toHaveBeenCalledWith(running.id);
    // 实时完成先交给画布判断可见性；画布回调后才弹提示。
    await waitFor(() =>
      expect(view.canvas!.focusOfferRequest).toMatchObject({
        nodeId: 'empty-one',
        label: 'empty-one',
      }),
    );
    expect(screen.queryByText(/已生成完成/)).not.toBeInTheDocument();
    act(() => view.canvas!.onCompletedNodeOffscreen!('empty-one', 'empty-one'));
    expect(
      await screen.findByText('「empty-one」已生成完成，是否聚焦到该节点？'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /聚\s*焦/ }));
    expect(view.canvas!.revealNodesRequest).toMatchObject({
      nodeIds: ['empty-one'],
      requestId: 1,
    });
    act(() => view.canvas!.onNodesChange([{ type: 'remove', id: 'empty-one' }]));
    expect(view.canvas!.nodes.map((node) => node.id)).not.toContain('empty-one');
    act(() => view.canvas!.onUndoCanvas?.());
    expect(view.canvas!.nodes[0].data).toMatchObject({
      prompt: '用户编辑',
      runStatus: 'succeeded',
      runProgress: 100,
      resultAsset,
    });
  });

  it('提交响应直接成功时只提示一声，后续查询同一结果不重复', async () => {
    canvas.nodes = [imageNode('direct', 'image-model')];
    await renderCanvas(1);
    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]!));
    await waitFor(() => expect(view.canvas!.nodes[0]!.data.runStatus).toBe('succeeded'));
    expect(playCompletionSound).toHaveBeenCalledExactlyOnceWith(view.canvas!.nodes[0]!.data.runId);
  });

  it('SSE 首次回放、失败和取消都不播放提示音', async () => {
    let emit: Parameters<typeof auth.openAuthEventStream>[1] | undefined;
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, onEvent) => {
      emit = onEvent;
    });
    await renderCanvas();
    for (const [index, status] of (['succeeded', 'failed', 'cancelled'] as const).entries()) {
      const run = runRecord({
        id: 'run-' + index,
        targetNodeId: 'empty-one',
        status,
        error: undefined,
      });
      act(() => emit!('run.updated', JSON.stringify(run)));
      expect(view.canvas!.nodes[0]!.data.runStatus).toBe(status);
    }
    expect(playCompletionSound).not.toHaveBeenCalled();
  });

  it('打开项目恢复历史成功运行时不弹完成提示也不响铃', async () => {
    const api = fetchMock.getMockImplementation()!;
    const restored = runRecord({
      id: 'run-restored',
      targetNodeId: 'empty-one',
      status: 'succeeded',
      progress: 100,
      error: undefined,
      result: {
        summary: '恢复的历史结果',
        mediaType: 'text',
        targetNodeId: 'empty-one',
        provider: 'newapi',
        inputCount: 0,
        asset: { assetId: 'restored-asset', version: 1, contentUrl: '/synthetic/restored' },
      },
    });
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/v1/projects/${project.id}/runs`) && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve(json({ runs: [restored] }));
      }
      return api(input, init);
    });
    await renderCanvas(1);
    await waitFor(() =>
      expect(view.canvas!.nodes.find((node) => node.id === 'empty-one')?.data.runStatus).toBe(
        'succeeded',
      ),
    );
    expect(screen.queryByText(/已生成完成/)).not.toBeInTheDocument();
    expect(view.canvas!.focusOfferRequest).toBeNull();
    expect(playCompletionSound).not.toHaveBeenCalled();
  });

  it('保存进行中继续编辑保留原请求，新编辑在下一修订串行保存', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const pending: Array<{ response: ReturnType<typeof pendingResponse>; body: CanvasDocument }> =
      [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        const response = pendingResponse();
        pending.push({ response, body: JSON.parse(String(init.body)) });
        return response.promise;
      }
      return api(input, init);
    });
    fillNode('empty-one', '第一次编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(pending).toHaveLength(1));
    fillNode('empty-one', '保存中的新编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(pending).toHaveLength(1);
    await act(async () =>
      pending[0].response.resolve(json({ canvas: { ...pending[0].body, revision: 2 } })),
    );
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].body.nodes[0].data.prompt).toBe('第一次编辑');
    expect(pending[1].body).toMatchObject({
      revision: 2,
      nodes: [{ data: { prompt: '保存中的新编辑' } }, expect.anything()],
    });
    await act(async () =>
      pending[1].response.resolve(json({ canvas: { ...pending[1].body, revision: 3 } })),
    );
    await waitFor(() =>
      expect(screen.getByRole('status', { name: '已保存到项目' })).toBeInTheDocument(),
    );
    expect(pending).toHaveLength(2);
  });

  it('409 远端内容不同时自动接纳远端，备份本地且不重复保存', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    const requests: CanvasDocument[] = [];
    let conflict = false;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        requests.push(JSON.parse(String(init.body)));
        if (requests.length === 1) {
          conflict = true;
          return Promise.resolve(json({ revision: 7 }, 409));
        }
        throw new Error('冲突后不得再次写入');
      }
      if (String(input).endsWith('/canvas') && conflict) {
        const remote = structuredClone(canvas);
        remote.revision = 7;
        remote.nodes[0].data.prompt = '同一提示词的远端编辑';
        return Promise.resolve(json({ canvas: remote }));
      }
      return api(input, init);
    });
    fillNode('empty-one', '冲突前编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await screen.findByRole('status', { name: '已同步外部更新' });
    expect(requests).toHaveLength(1);
    expect(view.canvas!.nodes[0].data.prompt).toBe('同一提示词的远端编辑');
    const draftKey = `multimodal-canvas:canvas:${session.user.id}:${project.id}`;
    const backupKey = localStorage.getItem(draftKey + ':conflict-backup')!;
    expect(JSON.parse(localStorage.getItem(backupKey)!).nodes[0].data.prompt).toBe('冲突前编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(requests).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '画布存在外部更新' })).not.toBeInTheDocument();
  });

  it('409 远端已包含冻结提交时只确认修订，不重复 PATCH', async () => {
    await renderCanvas();
    const api = fetchMock.getMockImplementation()!;
    let submitted: CanvasDocument | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/canvas') && init?.method === 'PATCH') {
        submitted = JSON.parse(String(init.body));
        return Promise.resolve(json({ revision: 7 }, 409));
      }
      if (String(input).endsWith('/canvas') && submitted)
        return Promise.resolve(json({ canvas: { ...submitted, revision: 7 } }));
      return api(input, init);
    });
    fillNode('empty-one', '已经在远端的编辑');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await screen.findByRole('status', { name: '已保存到项目' });
    expect(canvasRequests()).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: '画布存在外部更新' })).not.toBeInTheDocument();
  });

  it('只修改组名也会触发既有 400ms 自动保存', async () => {
    canvas.groups = [
      {
        id: 'group-a',
        name: '原组名',
        position: { x: 0, y: 0 },
        width: 700,
        height: 500,
        nodeIds: [],
      },
    ];
    await renderCanvas();
    act(() => view.canvas!.onRenameGroup?.('group-a', '新组名'));
    await waitFor(() => expect(canvasRequests()).toHaveLength(1));
    expect(JSON.parse(String(canvasRequests()[0][1]?.body)).groups[0].name).toBe('新组名');
  });
});

describe('App 运行受理后的结果解绑', () => {
  /** 旧成功运行绑定的资产：解绑只影响当前展示，资产版本仍留在资源库与运行记录中。 */
  const oldResultAsset = {
    assetId: 'old-result-asset',
    version: 1,
    contentUrl: '/v1/assets/old-result-asset/content',
    mimeType: 'image/png',
    sizeBytes: 1024,
  };
  const oldResultTiming = {
    nodeId: 'image-node',
    startedAt: '2026-09-25T00:00:00.000Z',
    finishedAt: '2026-09-25T00:00:12.400Z',
    outcome: 'succeeded' as const,
  };

  /** 画布文档本身不保存 resultAsset，旧结果由打开项目时的运行记录恢复并绑定。 */
  function oldSucceededRun() {
    return runRecord({
      id: 'run-old-succeeded',
      targetNodeId: 'image-node',
      status: 'succeeded',
      progress: 100,
      error: undefined,
      result: {
        provider: 'newapi',
        summary: '旧结果',
        targetNodeId: 'image-node',
        mediaType: 'image',
        inputCount: 0,
        asset: oldResultAsset,
      },
      nodeTimings: { 'image-node': oldResultTiming },
    });
  }

  /** 捕获项目运行事件流，测试直接发布运行生命周期事件。 */
  function captureRunEvents() {
    let onEvent: Parameters<typeof auth.openAuthEventStream>[1] | undefined;
    vi.mocked(auth.openAuthEventStream).mockImplementation(async (_url, callback) => {
      onEvent = callback;
    });
    return (run: PublicRunRecord) => {
      if (!onEvent) throw new Error('项目运行事件尚未订阅');
      onEvent('run.updated', JSON.stringify(run));
    };
  }

  /** 新运行被受理后的生命周期事件；没有 result.asset 表示旧结果已解绑。 */
  function acceptedRun(
    status: RunRecord['status'] = 'running',
    updatedAt = '2026-09-26T00:00:02.000Z',
  ) {
    return runRecord({
      id: 'run-new',
      targetNodeId: 'image-node',
      status,
      progress: status === 'running' ? 5 : 0,
      error: status === 'failed' ? '新请求失败' : undefined,
      createdAt: '2026-09-26T00:00:00.000Z',
      updatedAt,
      snapshot: imageRunSnapshot(2, 'image-new'),
    });
  }

  beforeEach(() => {
    canvas = { revision: 1, nodes: [imageNode('image-node', 'image-old')], edges: [] };
    // 旧结果同时存在于资源库；解绑当前展示不能把它从资源库或运行记录中删除。
    resourceAssets = [
      {
        id: 'old-result-asset',
        name: '旧结果',
        mediaType: 'image',
        mimeType: 'image/png',
        contentUrl: '/v1/assets/old-result-asset/content',
        sizeBytes: 1024,
        status: 'ready',
        tags: [],
      },
    ];
    projectRuns = [oldSucceededRun()];
  });

  it('仅收到四图运行完成事件就同步四个来源节点，保留原节点且不回写画布', async () => {
    const emit = captureRunEvents();
    await renderCanvas(0);
    act(() => emit(acceptedRun()));
    const imageAssets = [1, 2, 3, 4].map((i) => ({ assetId: `image-${i}`, version: 1 }));
    canvas.revision += 1;
    for (const [i, { assetId }] of imageAssets.entries()) {
      canvas.nodes.push({
        id: `source-${i}`,
        type: 'image',
        position: { x: 540 + (i % 2) * 416, y: 100 + Math.floor(i / 2) * 310 },
        data: {
          label: `图 ${i + 1}`,
          mode: 'source',
          mediaType: 'image',
          assetId,
          contentUrl: `/v1/assets/${assetId}/versions/1/content`,
          mimeType: 'image/png',
        },
      });
    }
    const completed = {
      ...acceptedRun('succeeded', '2026-09-26T00:00:05.000Z'),
      progress: 100,
      result: { ...oldSucceededRun().result!, asset: imageAssets[0], imageAssets },
    };
    act(() => emit(completed));
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(5));
    act(() => emit(completed));
    expect(view.canvas!.nodes[0].data).toMatchObject({
      mode: 'generate',
      runStatus: 'succeeded',
      resultAsset: imageAssets[0],
    });
    expect(view.canvas!.nodes.slice(1).map((node) => node.data.assetId)).toEqual(
      imageAssets.map((image) => image.assetId),
    );
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('受理新运行后立即解绑旧结果，旧资产与运行记录仍然保留', async () => {
    const emit = captureRunEvents();
    await renderCanvas(0);
    await waitFor(() =>
      expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
        assetId: 'old-result-asset',
        version: 1,
      }),
    );

    act(() => emit(acceptedRun()));
    await waitFor(() => {
      const data = view.canvas!.nodes[0]?.data;
      expect(data?.resultAsset).toBeUndefined();
      expect(data?.resultTiming).toBeUndefined();
      expect(data?.runStatus).toBe('running');
    });
    // 解绑只停止把旧结果当作当前输出，资产与历史运行没有被删除。
    expect(view.resource?.assets.map((entry) => entry.id)).toContain('old-result-asset');
    expect(projectRuns[0]?.result?.asset?.assetId).toBe('old-result-asset');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    // 新运行成功后只绑定新结果，不回填旧资产。
    const newResultAsset = {
      assetId: 'new-result-asset',
      version: 1,
      contentUrl: '/v1/assets/new-result-asset/content',
      mimeType: 'image/png',
    };
    act(() =>
      emit({
        ...acceptedRun('succeeded', '2026-09-26T00:00:05.000Z'),
        progress: 100,
        result: {
          provider: 'newapi',
          summary: '新结果',
          targetNodeId: 'image-node',
          mediaType: 'image',
          inputCount: 0,
          asset: newResultAsset,
        },
        nodeTimings: {
          'image-node': {
            nodeId: 'image-node',
            startedAt: '2026-09-26T00:00:00.000Z',
            finishedAt: '2026-09-26T00:00:05.000Z',
            outcome: 'succeeded' as const,
          },
        },
      }),
    );
    await waitFor(() =>
      expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
        assetId: 'new-result-asset',
        version: 1,
      }),
    );
    expect(view.canvas!.nodes[0]?.data.resultTiming?.finishedAt).toBe('2026-09-26T00:00:05.000Z');
  });

  it('提交被拒绝时保留当前结果展示', async () => {
    await renderCanvas(0);
    await waitFor(() =>
      expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
        assetId: 'old-result-asset',
      }),
    );
    const api = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost:3000').pathname;
      if (path === '/v1/nodes/image-node/runs' && init?.method === 'POST')
        return Promise.resolve(json({ error: '提交被拒绝：项目正在同步' }, 500));
      return api(input, init);
    });

    act(() => view.canvas!.onRunNode(view.canvas!.nodes[0]));
    await screen.findByText('提交被拒绝：项目正在同步');
    // 提交被拒绝不算受理新运行，旧结果继续作为当前输出。
    expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
      assetId: 'old-result-asset',
    });
    expect(view.canvas!.nodes[0]?.data.resultTiming?.outcome).toBe('succeeded');
    expect(view.canvas!.nodes[0]?.data.runStatus).toBe('succeeded');
  });

  it.each(['failed', 'cancelled'] as const)('受理后的新运行 %s 不会恢复旧结果', async (status) => {
    const emit = captureRunEvents();
    await renderCanvas(0);
    await waitFor(() =>
      expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
        assetId: 'old-result-asset',
      }),
    );
    act(() => emit(acceptedRun()));
    await waitFor(() => expect(view.canvas!.nodes[0]?.data.resultAsset).toBeUndefined());

    act(() => emit(acceptedRun(status, '2026-09-26T00:00:03.000Z')));
    await waitFor(() => {
      const data = view.canvas!.nodes[0]?.data;
      expect(data?.runStatus).toBe(status);
      expect(data?.resultAsset).toBeUndefined();
      expect(data?.resultTiming).toBeUndefined();
    });
  });

  it('首屏和事件流都订阅节点最新状态，合批时隔离坏消息和其他项目并忽略迟到的成功', async () => {
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas!.nodes[0]?.data.runId).toBe('run-old-succeeded'));
    const restore = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith(`/v1/projects/${project.id}/runs`),
    );
    expect(new Headers(restore?.[1]?.headers).get('X-Canvas-Run-View')).toBe('latest');
    const options = vi.mocked(auth.openAuthEventStream).mock.calls.at(-1)?.[3];
    expect(options?.runView).toBe('latest');
    expect(options?.onRunBatch).toBeTypeOf('function');
    act(() =>
      options!.onRunBatch!([
        JSON.stringify(acceptedRun()),
        '{',
        JSON.stringify(acceptedRun('failed', '2026-09-26T00:00:03.000Z')),
        JSON.stringify({
          ...acceptedRun('running', '2026-09-26T00:00:04.000Z'),
          projectId: 'other',
        }),
        JSON.stringify(oldSucceededRun()),
      ]),
    );
    expect(view.canvas!.nodes[0]?.data).toMatchObject({ runId: 'run-new', runStatus: 'failed' });
    expect(view.canvas!.nodes[0]?.data.resultAsset).toBeUndefined();
  });

  it('迟到的旧成功运行事件不能重新挂回旧结果', async () => {
    const emit = captureRunEvents();
    await renderCanvas(0);
    await waitFor(() =>
      expect(view.canvas!.nodes[0]?.data.resultAsset).toMatchObject({
        assetId: 'old-result-asset',
      }),
    );
    act(() => emit(acceptedRun()));
    await waitFor(() => expect(view.canvas!.nodes[0]?.data.resultAsset).toBeUndefined());

    // 例如重连后补发的旧成功事件：createdAt 更早，按排序规则被忽略。
    act(() => emit({ ...oldSucceededRun(), updatedAt: '2026-09-26T00:00:02.000Z' }));
    expect(view.canvas!.nodes[0]?.data.resultAsset).toBeUndefined();
    expect(view.canvas!.nodes[0]?.data.runStatus).toBe('running');
  });

  it('重载时最新运行为失败，不回填更早的成功结果', async () => {
    projectRuns = [
      oldSucceededRun(),
      runRecord({
        id: 'run-new-failed',
        targetNodeId: 'image-node',
        status: 'failed',
        progress: 100,
        error: '新请求失败',
        createdAt: '2026-09-25T09:00:00.000Z',
        updatedAt: '2026-09-25T09:00:03.000Z',
        snapshot: imageRunSnapshot(2, 'image-new'),
        nodeTimings: {
          'image-node': {
            nodeId: 'image-node',
            startedAt: '2026-09-25T09:00:00.000Z',
            finishedAt: '2026-09-25T09:00:03.000Z',
            outcome: 'failed',
          },
        },
      }),
    ];
    await renderCanvas(1);
    await waitFor(() => expect(view.canvas!.nodes[0]?.data.runStatus).toBe('failed'));
    expect(view.canvas!.nodes[0]?.data.resultAsset).toBeUndefined();
    expect(view.canvas!.nodes[0]?.data.resultTiming).toBeUndefined();
  });

  it('受理新运行后下游节点标记待更新，不再把旧上游输出当作有效输入', async () => {
    const downstream = imageNode('downstream-node', 'image-old');
    downstream.data = { ...downstream.data, prompt: '基于上游结果生成' };
    canvas = {
      revision: 1,
      nodes: [imageNode('image-node', 'image-old'), downstream],
      edges: [
        {
          id: 'edge-parent-downstream',
          sourceNodeId: 'image-node',
          targetNodeId: 'downstream-node',
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    const emit = captureRunEvents();
    await renderCanvas(0);
    await waitFor(() =>
      expect(
        view.canvas!.nodes.find((node) => node.id === 'image-node')?.data.resultAsset,
      ).toMatchObject({ assetId: 'old-result-asset' }),
    );

    act(() => emit(acceptedRun()));
    await waitFor(() => {
      const parent = view.canvas!.nodes.find((node) => node.id === 'image-node');
      const child = view.canvas!.nodes.find((node) => node.id === 'downstream-node');
      expect(parent?.data.resultAsset).toBeUndefined();
      expect(child?.data.stale).toBe(true);
      expect(child?.data.resultAsset).toBeUndefined();
    });
  });
});

describe('复制节点与分叉分组凭据保留', () => {
  it('复制视频生成节点 32 连续递增为 33、34，保留原分组 credentialId 并可直接提交生成', async () => {
    const source: CanvasDocument['nodes'][number] = {
      ...videoNode('video-32', 'seedance-2.5-official'),
      data: {
        ...videoNode('video-32', 'seedance-2.5-official').data,
        label: '视频生成节点 32',
        credentialId: 'cred-a',
        prompt: '原镜头提示词',
        assetId: 'asset-video-32',
        contentUrl: '/v1/assets/asset-video-32/content',
      },
    };
    canvas = { revision: 1, nodes: [source], edges: [] };
    const baseApi = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost:3000',
      );
      if (url.pathname === '/v1/models') {
        return json({
          models: [
            {
              id: 'seedance-2.5-official',
              name: 'seedance-2.5-official',
              mediaTypes: ['video'],
              credentialId: 'cred-a',
              group: '视频分组A',
            },
            {
              id: 'seedance-2.5-official',
              name: 'seedance-2.5-official',
              mediaTypes: ['video'],
              credentialId: 'cred-b',
              group: '视频分组B',
            },
          ],
        });
      }
      return baseApi(input, init);
    });
    await renderCanvas(0);
    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(1));

    act(() => {
      view.canvas!.onDuplicateNode!('video-32');
      view.canvas!.onDuplicateNode!('video-32');
    });

    await waitFor(() => expect(view.canvas!.nodes).toHaveLength(3));
    const copied33 = view.canvas!.nodes.find((node) => node.data.label === '视频生成节点 33');
    const copied34 = view.canvas!.nodes.find((node) => node.data.label === '视频生成节点 34');
    expect(copied33?.data.credentialId).toBe('cred-a');
    expect(copied34?.data.credentialId).toBe('cred-a');

    await act(async () => view.canvas!.onRunNode(copied33!, 'sameNode'));
    const runPost = fetchMock.mock.calls.find(
      ([url, init]) =>
        init?.method === 'POST' && String(url).includes(`/v1/nodes/${copied33!.id}/runs`),
    );
    expect(runPost).toBeDefined();
    expect(JSON.parse(String(runPost![1]!.body))).toMatchObject({
      modelAlias: 'seedance-2.5-official',
      credentialId: 'cred-a',
    });
  });

  it('历史节点缺少 credentialId 时，分叉新节点在目录唯一匹配下自动补齐分组凭据', async () => {
    const legacy: CanvasDocument['nodes'][number] = {
      ...videoNode('legacy-video', 'unique-video'),
      data: {
        ...videoNode('legacy-video', 'unique-video').data,
        label: '视频生成节点 10',
        prompt: '旧节点提示词',
        assetId: 'asset-legacy-video',
        contentUrl: '/v1/assets/asset-legacy-video/content',
      },
    };
    canvas = { revision: 1, nodes: [legacy], edges: [] };
    projectRuns = [
      videoRunRecord({
        id: 'run-legacy-video',
        targetNodeId: 'legacy-video',
        modelAlias: 'unique-video',
        status: 'succeeded',
        error: undefined,
      }),
    ];
    const baseApi = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'http://localhost:3000',
      );
      if (url.pathname === '/v1/models') {
        return json({
          models: [
            {
              id: 'unique-video',
              name: 'unique-video',
              mediaTypes: ['video'],
              credentialId: 'cred-unique',
              group: '唯一视频分组',
            },
          ],
        });
      }
      return baseApi(input, init);
    });
    await renderCanvas(0);
    await waitFor(() =>
      expect(view.canvas!.nodes.find((node) => node.id === 'legacy-video')).toBeDefined(),
    );
    await act(async () =>
      view.canvas!.onRunNode(
        view.canvas!.nodes.find((node) => node.id === 'legacy-video')!,
        'newNode',
      ),
    );
    const child = view.canvas!.nodes.find((node) => node.id !== 'legacy-video');
    expect(child?.data.modelAlias).toBe('unique-video');
    expect(child?.data.credentialId).toBe('cred-unique');
  });
});

describe('运行前拦截未生成的空上游节点', () => {
  it('目标视频节点连接了未生成的空视频节点时，不提交运行并提示先删除或断开', async () => {
    const empty73: CanvasDocument['nodes'][number] = {
      ...videoNode('node-73', 'seedance-2.5-official'),
      data: {
        ...videoNode('node-73', 'seedance-2.5-official').data,
        label: '视频生成节点 73',
        prompt: '',
      },
    };
    const target68: CanvasDocument['nodes'][number] = {
      ...videoNode('node-68', 'seedance-2.5-official'),
      data: {
        ...videoNode('node-68', 'seedance-2.5-official').data,
        label: '视频生成节点 68',
        prompt: '正式镜头提示词',
      },
    };
    canvas = {
      revision: 1,
      nodes: [empty73, target68],
      edges: [
        {
          id: 'edge-73-68',
          sourceNodeId: 'node-73',
          targetNodeId: 'node-68',
          sourceHandle: 'output:video',
          targetHandle: 'input:content',
          order: 0,
        },
      ],
    };
    await renderCanvas(1);
    await waitFor(() =>
      expect(view.canvas!.nodes.find((node) => node.id === 'node-68')).toBeDefined(),
    );

    await act(async () => {
      view.canvas!.onRunNode(
        view.canvas!.nodes.find((node) => node.id === 'node-68')!,
        'sameNode',
      );
    });

    await waitFor(() =>
      expect(
        screen.getByText(
          '前面连着未生成的空节点「视频生成节点 73」（无提示词和素材），继续提交会先运行该空节点；请先删除前面的空节点或断开连线后再重试',
        ),
      ).toBeInTheDocument(),
    );
    const runPosts = fetchMock.mock.calls.filter(([input, init]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.includes('/v1/nodes/') && url.endsWith('/runs') && init?.method === 'POST';
    });
    expect(runPosts).toHaveLength(0);
  });
});
