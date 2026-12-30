import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CanvasAssistantPanel } from './CanvasAssistantPanel';
import { MemoryAssistantStorage, createEmptyConversation } from './assistant-storage';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

afterEach(() => {
  cleanup();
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

    // Locate valid node & deleted node feedback
    fireEvent.click(screen.getByRole('button', { name: '定位节点：镜头 1' }));
    expect(onLocateNode).toHaveBeenCalledWith('n1');
    fireEvent.click(screen.getByRole('button', { name: '定位节点：已删节点' }));
    expect(screen.getByText('该节点已删除或不属于当前项目')).toBeInTheDocument();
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
});
