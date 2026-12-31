import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantInstructionSettings } from '@multimodal-canvas/domain';
import {
  assistantInstructionsClient,
  InstructionConflictError,
} from './assistant-instructions-client';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CanvasAssistantPanel } from './CanvasAssistantPanel';
import { MemoryAssistantStorage, createEmptyConversation } from './assistant-storage';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

const cloud = new Map<string, AssistantInstructionSettings>();
beforeEach(() => {
  cloud.clear();
  vi.spyOn(assistantInstructionsClient, 'get').mockImplementation(
    async (id) => cloud.get(id) ?? { enabled: false, content: '', revision: 0 },
  );
  vi.spyOn(assistantInstructionsClient, 'save').mockImplementation(async (id, value) => {
    if ((cloud.get(id)?.revision ?? 0) !== value.revision) throw new InstructionConflictError();
    const saved = { ...value, revision: value.revision + 1 };
    cloud.set(id, saved);
    return saved;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeNdjsonResponse(events: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
  });
}

describe('CanvasAssistantPanel', () => {
  it('大选区只解析前三个标签，切换选区和改名会更新显示', async () => {
    const nodes = Array.from({ length: 5000 }, (_, index) => ({
      id: String(index),
      label: `镜头 ${index}`,
      type: 'image' as const,
    }));
    const lookup = vi.spyOn(nodes, 'find');
    const props = {
      accountId: 'acc-selection',
      projectId: 'project-selection',
      canvasRevision: 1,
      nodes,
      selectedNodeIds: nodes.map(({ id }) => id),
      assets: [],
      skills: [],
      models: [],
      storage: new MemoryAssistantStorage(),
      onLocateNode: vi.fn(),
    };
    const { rerender } = render(<CanvasAssistantPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    expect(await screen.findByText('+4997 个选中')).toBeVisible();
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('选中: 镜头 3')).toBeNull();
    rerender(
      <CanvasAssistantPanel
        {...props}
        nodes={[{ ...nodes[3]!, label: '新名称' }]}
        selectedNodeIds={['3']}
      />,
    );
    fireEvent.click(screen.getByText('选中: 新名称'));
    expect(props.onLocateNode).toHaveBeenCalledWith('3');
    expect(screen.queryByText('+4997 个选中')).toBeNull();
  });

  it('supports model selection, streaming turn, tool trace, canvas.changed, and node citation locate', async () => {
    const storage = new MemoryAssistantStorage();
    const onLocateNode = vi.fn();
    const onCanvasChanged = vi.fn();
    const capturedBodies: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(payload);
      const turnId = String(payload.turnId);
      const convId = String(payload.conversationId);
      return makeNdjsonResponse([
        { type: 'turn.started', turnId, seq: 1, conversationId: convId },
        {
          type: 'tool.started',
          turnId,
          seq: 2,
          callId: 'c1',
          toolName: 'apply_canvas_operations',
        },
        {
          type: 'tool.finished',
          turnId,
          seq: 3,
          callId: 'c1',
          toolName: 'apply_canvas_operations',
          status: 'succeeded',
          summary: '已保存变更',
          nodeCitations: [
            { nodeId: 'n1', label: '镜头 1' },
            { nodeId: 'deleted-1', label: '已删节点' },
          ],
        },
        { type: 'canvas.changed', turnId, seq: 4, revision: 9, affectedNodeIds: ['n1'] },
        { type: 'message.delta', turnId, seq: 5, text: '已处理完成。' },
        {
          type: 'usage',
          turnId,
          seq: 6,
          usage: { step: 1, requestId: 'req-1', receiptStatus: 'settled' },
        },
        {
          type: 'done',
          turnId,
          seq: 7,
          status: 'completed',
          requestIds: ['req-1'],
          runIds: [],
        },
      ]);
    });

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        canvasRevision={8}
        nodes={[{ id: 'n1', label: '镜头 1', type: 'video' }]}
        selectedNodeIds={['n1']}
        assets={[{ assetId: 'a1', name: '女主 V1', version: 1, mediaType: 'image' }]}
        skills={[{ id: 'sk1', name: '分镜技能', enabled: true }]}
        models={[
          {
            id: 'gpt-5.6',
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={onLocateNode}
        onCanvasChanged={onCanvasChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));

    // Select model via bottom popover and switch mode to Ask
    const modelTrigger = screen.getByRole('button', { name: '选择对话模型' });
    await waitFor(() => expect(modelTrigger).toBeEnabled());
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole('option', { name: 'default · gpt-5.6' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    // Typing @ then selecting removes the trailing @query token
    const textarea = screen.getByLabelText('向画布助手提问') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请看 @女主' } });
    fireEvent.click(await screen.findByText('女主 V1'));
    expect(textarea.value).toBe('请看');

    fireEvent.click(screen.getByRole('button', { name: '/ 技能' }));
    fireEvent.click(await screen.findByText('分镜技能'));

    fireEvent.change(textarea, { target: { value: '检查这个节点' } });

    // IME Enter must not submit
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    expect(fetchImpl).not.toHaveBeenCalled();

    // Normal Enter submits
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('已处理完成。')).toBeInTheDocument());
    expect(onCanvasChanged).toHaveBeenCalledWith(9);
    expect(capturedBodies[0]).toMatchObject({
      mode: 'ask',
      model: { group: 'default', modelAlias: 'gpt-5.6', credentialId: CREDENTIAL_ID },
      context: {
        selection: { revision: 8, nodeIds: ['n1'] },
        references: [
          { type: 'asset', assetId: 'a1', version: 1, mediaType: 'image' },
          { type: 'skill', skillId: 'sk1' },
        ],
      },
    });
    expect((capturedBodies[0]!.model as Record<string, unknown>).reasoningEffort).toBeUndefined();

    const executionDetails = screen.getByText('执行详情');
    expect(executionDetails.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('req-1')).not.toBeVisible();
    expect(screen.getByText('编辑画布')).not.toBeVisible();
    fireEvent.click(executionDetails);
    expect(screen.getByText('req-1')).toBeVisible();
    expect(screen.getByText('编辑画布')).toBeVisible();
    fireEvent.click(executionDetails);
    expect(screen.getByText('请求编号')).not.toBeVisible();

    // Locate valid node & deleted node feedback
    fireEvent.click(screen.getByRole('button', { name: '定位节点：镜头 1' }));
    expect(onLocateNode).toHaveBeenCalledWith('n1');
    fireEvent.click(screen.getByRole('button', { name: '定位节点：已删节点' }));
    expect(screen.getByText('该节点已删除或不属于当前项目')).toBeInTheDocument();
  });

  it('copies questions and replies, edits the latest question, and resends a failed turn', async () => {
    const storage = new MemoryAssistantStorage();
    const model = {
      group: 'default',
      modelAlias: 'gpt-5.6',
      credentialId: CREDENTIAL_ID,
    };
    const conversation = createEmptyConversation({
      accountId: 'acc-1',
      projectId: 'proj-1',
      id: 'conversation-actions',
      model,
    });
    const now = new Date().toISOString();
    conversation.messages = [
      {
        id: 'question-1',
        role: 'user',
        content: '原始失败提问',
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        requestIds: [],
        runIds: [],
        toolTraces: [],
        nodeCitations: [],
        usages: [],
      },
      {
        id: 'reply-1',
        role: 'assistant',
        content: '上次请求失败',
        status: 'failed',
        createdAt: now,
        updatedAt: now,
        requestIds: [],
        runIds: [],
        toolTraces: [],
        nodeCitations: [],
        usages: [],
        errorMessage: '请求失败',
      },
    ];
    await storage.saveConversation(conversation);

    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestBodies.push(body);
      return makeNdjsonResponse([
        {
          type: 'turn.started',
          turnId: body.turnId,
          seq: 1,
          conversationId: body.conversationId,
        },
        { type: 'message.delta', turnId: body.turnId, seq: 2, text: '重新生成的答复' },
        {
          type: 'done',
          turnId: body.turnId,
          seq: 3,
          status: 'completed',
          requestIds: [],
          runIds: [],
        },
      ]);
    });

    try {
      render(
        <CanvasAssistantPanel
          accountId="acc-1"
          projectId="proj-1"
          canvasRevision={1}
          nodes={[]}
          selectedNodeIds={[]}
          assets={[]}
          skills={[]}
          models={[
            {
              id: 'gpt-5.6',
              group: 'default',
              credentialId: CREDENTIAL_ID,
              mediaTypes: ['text'],
              available: true,
            },
          ]}
          storage={storage}
          fetchImpl={fetchImpl}
          onLocateNode={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
      const question = await screen.findByText('原始失败提问');
      const questionArticle = question.closest('article');
      expect(questionArticle).not.toBeNull();
      await waitFor(() =>
        expect(
          within(questionArticle as HTMLElement).getByRole('button', { name: '重发本条提问' }),
        ).toBeEnabled(),
      );
      fireEvent.click(
        within(questionArticle as HTMLElement).getByRole('button', { name: '复制提问' }),
      );
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('原始失败提问'));

      fireEvent.click(
        within(questionArticle as HTMLElement).getByRole('button', { name: '重发本条提问' }),
      );
      await screen.findByText('重新生成的答复');
      expect(requestBodies[0]).toMatchObject({ message: '原始失败提问', history: [] });

      fireEvent.click(screen.getByRole('button', { name: '复制回复' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('重新生成的答复'));

      fireEvent.click(
        within(questionArticle as HTMLElement).getByRole('button', { name: '编辑本条提问' }),
      );
      const textarea = screen.getByRole('textbox', { name: '向画布助手提问' });
      expect(textarea).toHaveValue('原始失败提问');
      expect(screen.getByText('正在编辑最新提问')).toBeInTheDocument();
      fireEvent.change(textarea, { target: { value: '改写后的提问' } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await screen.findAllByText('重新生成的答复');
      expect(requestBodies[1]).toMatchObject({ message: '改写后的提问', history: [] });
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('does not offer resend when a failed assistant turn already has a run', async () => {
    const storage = new MemoryAssistantStorage();
    const conversation = createEmptyConversation({
      accountId: 'acc-1',
      projectId: 'proj-1',
      id: 'conversation-with-run',
      model: { group: 'default', modelAlias: 'gpt-5.6', credentialId: CREDENTIAL_ID },
    });
    const now = new Date().toISOString();
    conversation.messages = [
      {
        id: 'question-with-run',
        role: 'user',
        content: '已经触发运行的提问',
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        requestIds: [],
        runIds: [],
        toolTraces: [],
        nodeCitations: [],
        usages: [],
      },
      {
        id: 'reply-with-run',
        role: 'assistant',
        content: '执行中断',
        status: 'failed',
        createdAt: now,
        updatedAt: now,
        requestIds: [],
        runIds: ['run-1'],
        toolTraces: [],
        nodeCitations: [],
        usages: [],
        errorMessage: '执行失败',
      },
    ];
    await storage.saveConversation(conversation);

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        canvasRevision={1}
        nodes={[]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          {
            id: 'gpt-5.6',
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={vi.fn()}
        onLocateNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    const question = await screen.findByText('已经触发运行的提问');
    const questionArticle = question.closest('article');
    expect(questionArticle).not.toBeNull();
    expect(
      within(questionArticle as HTMLElement).queryByRole('button', { name: '重发本条提问' }),
    ).not.toBeInTheDocument();
  });

  it('keeps composer actions available and follows a stream until the reader scrolls back', async () => {
    const storage = new MemoryAssistantStorage();
    const alias = 'a-long-model-name-for-testing-the-composer-layout-in-a-narrow-assistant-panel';
    await storage.saveLastModelSelection('acc-1', 'proj-1', {
      group: 'default',
      modelAlias: alias,
      credentialId: CREDENTIAL_ID,
    });
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let turnId = '';
    let conversationId = '';
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      ({ turnId, conversationId } = JSON.parse(String(init?.body)) as {
        turnId: string;
        conversationId: string;
      });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
        { headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } },
      );
    });
    const emit = async (event: Record<string, unknown>) => {
      await act(async () =>
        stream?.enqueue(encoder.encode(`${JSON.stringify({ turnId, ...event })}\n`)),
      );
    };

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        isMobile
        canvasRevision={1}
        nodes={[]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          {
            id: alias,
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    const toolbar = within(screen.getByRole('group', { name: '消息操作' }));
    expect(toolbar.getByRole('button', { name: '@ 引用' })).toBeEnabled();
    expect(toolbar.getByRole('button', { name: '/ 技能' })).toBeEnabled();
    await waitFor(() =>
      expect(toolbar.getByRole('button', { name: '选择对话模型' })).toHaveAttribute(
        'title',
        `default · ${alias}`,
      ),
    );
    expect(toolbar.getByRole('button', { name: '推理强度' })).toBeEnabled();

    const log = screen.getByRole('log', { name: '对话消息' });
    let scrollHeight = 500;
    let scrollTop = 0;
    const clientHeight = 200;
    Object.defineProperties(log, {
      clientHeight: { value: clientHeight },
      scrollHeight: { get: () => scrollHeight },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scrollHeight - clientHeight);
        },
      },
    });

    fireEvent.click(await screen.findByRole('button', { name: '概览当前画布' }));
    const textarea = screen.getByRole('textbox', { name: '向画布助手提问' });
    expect(textarea).toHaveValue('概览当前画布');
    expect(textarea).toHaveFocus();
    expect(fetchImpl).not.toHaveBeenCalled();
    fireEvent.click(toolbar.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(stream).toBeDefined());
    expect(toolbar.getByRole('button', { name: '停止' })).toBeEnabled();

    await emit({ type: 'turn.started', seq: 1, conversationId });
    scrollHeight = 680;
    await emit({ type: 'message.delta', seq: 2, text: '第一段' });
    expect(await screen.findByText('第一段')).toBeInTheDocument();
    expect(log.scrollTop).toBe(480);

    log.scrollTop = 75;
    fireEvent.scroll(log);
    scrollHeight = 780;
    await emit({ type: 'message.delta', seq: 3, text: ' 第二段' });
    expect(await screen.findByText('第一段 第二段')).toBeInTheDocument();
    expect(log.scrollTop).toBe(75);

    fireEvent.click(screen.getByRole('button', { name: '回到最新消息' }));
    expect(log.scrollTop).toBe(580);
    expect(log).toHaveFocus();
    expect(screen.queryByRole('button', { name: '回到最新消息' })).not.toBeInTheDocument();
    await emit({ type: 'done', seq: 4, status: 'completed', requestIds: [], runIds: [] });
    await act(async () => stream?.close());
    expect(await toolbar.findByRole('button', { name: '发送' })).toBeInTheDocument();
  });

  it('retains drafts across conversations, searches history, and reconciles interrupted turns read-only', async () => {
    const storage = new MemoryAssistantStorage();
    const conv = createEmptyConversation({
      accountId: 'acc-1',
      projectId: 'proj-1',
      id: 'conv-old',
      title: '旧方案记录',
      model: { group: 'default', modelAlias: 'gpt-5.6', credentialId: CREDENTIAL_ID },
    });
    conv.messages.push({
      id: 'msg-interrupted',
      turnId: 'turn-interrupted',
      role: 'assistant',
      content: '中断前输出',
      status: 'streaming',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      requestIds: ['req-old'],
      runIds: [],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    });
    await storage.saveConversation(conv);

    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      expect(init?.method).toBe('GET');
      if (String(url).includes('/turns/turn-interrupted')) {
        return new Response(
          JSON.stringify({
            turn: {
              version: 1,
              conversationId: 'conv-old',
              turnId: 'turn-interrupted',
              status: 'completed',
              requestIds: ['req-old'],
              runIds: ['run-99'],
              lastSeq: 5,
              updatedAt: '2026-12-29T01:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          receipt: {
            version: 1,
            requestId: 'req-old',
            model: 'gpt-5.6',
            group: 'default',
            status: 'settled',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        canvasRevision={1}
        nodes={[]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          {
            id: 'gpt-5.6',
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    expect(await screen.findByText('已中断')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '核对状态' }));
    await waitFor(() =>
      expect(
        screen.getByText(/已核对服务端状态：completed（回执状态：settled）/),
      ).toBeInTheDocument(),
    );

    // New conversation + draft retention + history search
    fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
    fireEvent.change(screen.getByLabelText('向画布助手提问'), { target: { value: '新会话草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '会话历史' }));
    fireEvent.change(screen.getByLabelText('搜索历史会话'), { target: { value: '中断前' } });
    expect(screen.getByRole('button', { name: /旧方案记录/ })).toBeInTheDocument();
  });

  it('isolates personal instructions across accounts, and excludes them from history when disabled', async () => {
    const storage = new MemoryAssistantStorage();
    await storage.saveInstructions('a', { enabled: true, content: '甲的写作偏好' });
    await storage.saveInstructions('b', { enabled: true, content: '乙的旧版偏好' });
    cloud.set('b', { enabled: true, content: '乙的写作偏好', revision: 5 });
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: typeof fetch = async (_, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const { turnId, conversationId } = body;
      return makeNdjsonResponse([
        { type: 'turn.started', turnId, seq: 1, conversationId },
        { type: 'message.delta', turnId, seq: 2, text: '答复' + bodies.length },
        { type: 'done', turnId, seq: 3, status: 'completed', requestIds: [], runIds: [] },
      ]);
    };
    const panel = (accountId: string) => (
      <CanvasAssistantPanel
        accountId={accountId}
        projectId="shared-project"
        canvasRevision={1}
        nodes={[]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          {
            id: '6.3Astra',
            group: '0.2',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={vi.fn()}
      />
    );
    const open = async () => {
      fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'AGENTS.md' })).toBeEnabled());
    };
    const send = async (index: number) => {
      fireEvent.change(screen.getByLabelText('向画布助手提问'), {
        target: { value: '提问' + index },
      });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await screen.findByText('答复' + index);
    };
    const { rerender } = render(panel('a'));
    await open();
    await send(1);
    expect(cloud.get('a')).toEqual({ enabled: true, content: '甲的写作偏好', revision: 1 });
    expect(bodies[0].message).toBe('提问1');
    expect(bodies[0].context).not.toHaveProperty('instructions');
    expect(JSON.stringify(await storage.listConversations('a', 'shared-project'))).not.toContain(
      '甲的写作偏好',
    );
    fireEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    fireEvent.click(screen.getByRole('switch', { name: '启用前置指令' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'AGENTS.md' })).toBeNull());
    await send(2);
    expect(bodies[1].context).not.toHaveProperty('instructions');
    expect(JSON.stringify(bodies[1])).not.toContain('甲的写作偏好');
    rerender(panel('b'));
    await open();
    expect(screen.queryByText('提问1')).toBeNull();
    await send(3);
    expect(bodies[2]).toMatchObject({ message: '提问3', history: [] });
    expect(bodies[2].context).not.toHaveProperty('instructions');
    expect(JSON.stringify(bodies[2])).not.toContain('甲的写作偏好');
    expect(cloud.get('a')).toEqual({ enabled: false, content: '甲的写作偏好', revision: 2 });
    expect(cloud.get('b')).toEqual({ enabled: true, content: '乙的写作偏好', revision: 5 });
    expect(assistantInstructionsClient.save).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    expect(screen.getByRole('textbox', { name: '前置指令' })).toHaveValue('乙的写作偏好');
    rerender(panel('a'));
    cloud.set('a', { enabled: false, content: '', revision: 3 });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'AGENTS.md' }));
    expect(screen.getByRole('textbox', { name: '前置指令' })).toHaveValue('');
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(assistantInstructionsClient.save).toHaveBeenCalledTimes(2);
  });

  it('auto-selects 0.2 group 6.3Astra with Xhigh reasoning effort and sends it in payload', async () => {
    const storage = new MemoryAssistantStorage();
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(payload);
      const turnId = String(payload.turnId);
      const convId = String(payload.conversationId);
      return makeNdjsonResponse([
        { type: 'turn.started', turnId, seq: 1, conversationId: convId },
        { type: 'message.delta', turnId, seq: 2, text: '默认模型响应。' },
        { type: 'done', turnId, seq: 3, status: 'completed', requestIds: [], runIds: [] },
      ]);
    });

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        canvasRevision={2}
        nodes={[{ id: 'n1', label: '镜头 1', type: 'video' }]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          {
            id: 'gpt-5.6',
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
          {
            id: '6.3Astra',
            group: '0.2',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
          },
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '选择对话模型' })).toHaveTextContent(
        '0.2 · 6.3Astra',
      ),
    );
    expect(screen.getByRole('button', { name: '推理强度' })).toHaveTextContent('Xhigh');

    fireEvent.change(screen.getByLabelText('向画布助手提问'), { target: { value: '帮我看画布' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByText('默认模型响应。')).toBeInTheDocument());
    expect(capturedBodies[0]).toMatchObject({
      mode: 'agent',
      model: {
        group: '0.2',
        modelAlias: '6.3Astra',
        credentialId: CREDENTIAL_ID,
        reasoningEffort: 'xhigh',
      },
    });
  });

  it('filters and searches model groups without switching the selected model until an option is chosen', async () => {
    const storage = new MemoryAssistantStorage();
    const modelAlias = 'shared-text';
    const secondCredentialId = '00000000-0000-4000-8000-000000000002';
    const firstGroup = '影视 Alpha';
    const secondGroup = 'script/beta';
    const initialModel = {
      group: firstGroup,
      modelAlias,
      credentialId: CREDENTIAL_ID,
      reasoningEffort: 'high',
    } as const;
    const selectedModel = { ...initialModel, group: secondGroup, credentialId: secondCredentialId };
    await storage.saveLastModelSelection('acc-1', 'proj-1', initialModel);
    const capturedModels: unknown[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const { turnId, conversationId, model } = JSON.parse(String(init?.body));
      capturedModels.push(model);
      return makeNdjsonResponse([
        { type: 'turn.started', turnId, seq: 1, conversationId },
        { type: 'message.delta', turnId, seq: 2, text: '分组模型已响应。' },
        { type: 'done', turnId, seq: 3, status: 'completed', requestIds: [], runIds: [] },
      ]);
    };
    const entry = (id: string, group: string, credentialId: string) => ({
      id,
      group,
      credentialId,
      mediaTypes: ['text'],
      available: true,
    });

    render(
      <CanvasAssistantPanel
        accountId="acc-1"
        projectId="proj-1"
        canvasRevision={2}
        nodes={[]}
        selectedNodeIds={[]}
        assets={[]}
        skills={[]}
        models={[
          entry(modelAlias, firstGroup, CREDENTIAL_ID),
          entry('story-writer', firstGroup, CREDENTIAL_ID),
          entry(modelAlias, secondGroup, secondCredentialId),
          entry('draft-planner', secondGroup, secondCredentialId),
        ]}
        storage={storage}
        fetchImpl={fetchImpl}
        onLocateNode={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /打开画布助手/ }));
    const trigger = screen.getByRole('button', { name: '选择对话模型' });
    await waitFor(() => expect(trigger).toHaveTextContent(`${firstGroup} · ${modelAlias}`));
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '对话模型列表' });
    const groups = within(dialog).getByRole('group', { name: '模型分组' });
    const options = within(within(dialog).getByRole('listbox', { name: '模型选项' }));
    const search = within(dialog).getByRole('searchbox', { name: '搜索对话模型' });
    const all = within(groups).getByRole('button', { name: '全部' });
    const first = within(groups).getByRole('button', { name: firstGroup });
    const second = within(groups).getByRole('button', { name: secondGroup });
    const firstShared = { name: `${firstGroup} · ${modelAlias}` };
    const secondShared = { name: `${secondGroup} · ${modelAlias}` };
    const alphaOnly = { name: `${firstGroup} · story-writer` };
    const betaOnly = { name: `${secondGroup} · draft-planner` };
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(first).toHaveAttribute('aria-pressed', 'true');
    expect(second).toHaveAttribute('aria-pressed', 'false');
    expect(options.getAllByRole('option')).toHaveLength(2);
    expect(options.getByRole('option', firstShared)).toHaveAttribute('aria-selected', 'true');
    expect(options.getByRole('option', alphaOnly)).toBeInTheDocument();
    expect(options.queryByRole('option', secondShared)).not.toBeInTheDocument();

    fireEvent.click(second);
    expect(second).toHaveAttribute('aria-pressed', 'true');
    expect(first).toHaveAttribute('aria-pressed', 'false');
    expect(options.getAllByRole('option')).toHaveLength(2);
    expect(options.getByRole('option', secondShared)).toHaveAttribute('aria-selected', 'false');
    expect(options.getByRole('option', betaOnly)).toBeInTheDocument();
    expect(options.queryByRole('option', firstShared)).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent(`${firstGroup} · ${modelAlias}`);
    expect(await storage.getLastModelSelection('acc-1', 'proj-1')).toEqual(initialModel);
    expect(capturedModels).toEqual([]);

    fireEvent.click(all);
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(second).toHaveAttribute('aria-pressed', 'false');
    expect(options.getAllByRole('option')).toHaveLength(4);
    expect(options.getByRole('option', firstShared)).toHaveAttribute('aria-selected', 'true');
    expect(options.getByRole('option', secondShared)).toHaveAttribute('aria-selected', 'false');

    fireEvent.click(first);
    fireEvent.change(search, { target: { value: 'DRAFT-PLANNER' } });
    expect(options.getAllByRole('option')).toHaveLength(1);
    expect(options.getByRole('option', betaOnly)).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '无匹配模型' } });
    expect(options.queryAllByRole('option')).toHaveLength(0);
    expect(within(dialog).getByText('没有匹配的可用文本模型')).toBeVisible();
    fireEvent.change(search, { target: { value: 'SCRIPT/BETA' } });
    expect(options.getAllByRole('option')).toHaveLength(2);
    expect(options.getByRole('option', secondShared)).toBeInTheDocument();
    expect(options.getByRole('option', betaOnly)).toBeInTheDocument();

    fireEvent.click(options.getByRole('option', secondShared));
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent(`${secondGroup} · ${modelAlias}`);
    expect(screen.getByRole('button', { name: '推理强度' })).toHaveTextContent(/^high$/);
    await waitFor(async () =>
      expect(await storage.getLastModelSelection('acc-1', 'proj-1')).toEqual(selectedModel),
    );

    fireEvent.click(trigger);
    const reopened = within(screen.getByRole('dialog', { name: '对话模型列表' }));
    const reopenedGroups = within(reopened.getByRole('group', { name: '模型分组' }));
    const reopenedOptions = within(reopened.getByRole('listbox', { name: '模型选项' }));
    expect(reopened.getByRole('searchbox', { name: '搜索对话模型' })).toHaveValue('');
    expect(reopenedGroups.getByRole('button', { name: secondGroup })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(reopenedGroups.getByRole('button', { name: firstGroup })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(reopenedOptions.getAllByRole('option')).toHaveLength(2);
    expect(reopenedOptions.getByRole('option', secondShared)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(reopenedOptions.queryByRole('option', firstShared)).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.change(screen.getByLabelText('向画布助手提问'), { target: { value: '核对型号' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('分组模型已响应。');
    expect(capturedModels).toEqual([selectedModel]);
  });
});
