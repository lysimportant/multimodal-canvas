import '@testing-library/jest-dom/vitest';

import { ConfigProvider } from 'antd';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TextResultContent } from './AssetPreview';

const resultUrl = 'https://text-fixtures.example.test/fixed-result.txt';
const fullText = [
  '第一行中文与 English 123 !@#',
  '',
  ...Array.from({ length: 40 }, (_, index) => `第${index + 1}段：保留完整正文、换行和标点。`),
  '末行：内容结束。',
].join('\n');
const expandLabel = '放大查看文字结果';
const originalClipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');

/** 所有读取只使用内存响应，不连接真实画布、存储或生成接口。 */
function mountText(
  props: Partial<ComponentProps<typeof TextResultContent>> = {},
  response: Response | Promise<Response> = new Response(fullText),
) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const save = vi.fn().mockResolvedValue(undefined);
  const change = vi.fn();
  const interaction = vi.fn();
  const loadState = vi.fn();
  const view = render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <TextResultContent
        url={resultUrl}
        onSave={save}
        onChange={change}
        onInteractionChange={interaction}
        onLoadStateChange={loadState}
        {...props}
      />
    </ConfigProvider>,
  );
  return { ...view, user, fetchMock, writeText, save, change, interaction, loadState };
}

async function openResult(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: expandLabel }));
  const dialog = await screen.findByRole('dialog', { name: '文字结果' });
  await waitFor(() => expect(dialog).toBeVisible());
  return dialog;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalClipboard) Object.defineProperty(window.navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(window.navigator, 'clipboard');
});

describe('文字结果放大 Dialog', () => {
  it('展示完整多行文本，复用已加载正文，双击或按编辑键不会编辑或保存', async () => {
    const { user, fetchMock, save, change } = mountText();
    const dialog = await openResult(user);
    expect(dialog).toBeVisible();
    expect(within(dialog).getByRole('heading', { name: '文字结果' })).toBeVisible();
    const output = within(dialog).getByLabelText('完整文字结果');
    expect(output.textContent).toBe(fullText);
    expect(output.textContent?.split('\n')).toHaveLength(43);
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument();
    expect(dialog.querySelector('[contenteditable="true"]')).toBeNull();
    await user.dblClick(output);
    fireEvent.keyDown(output, { key: 'F2', code: 'F2', keyCode: 113 });
    expect(output.textContent).toBe(fullText);
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(resultUrl);
    expect(save).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it('复制完整正文且保持交互锁；关闭按钮释放锁，不产生保存或额外请求', async () => {
    const { user, fetchMock, writeText, save, change, interaction } = mountText();
    const dialog = await openResult(user);
    await waitFor(() => expect(interaction).toHaveBeenLastCalledWith(true));
    const lockedFrom = interaction.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: '复制文字结果' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(fullText));
    expect(within(dialog).getByLabelText('完整文字结果').textContent).toBe(fullText);
    expect(dialog).toBeVisible();
    expect(interaction).toHaveBeenLastCalledWith(true);
    expect(interaction.mock.calls.slice(lockedFrom).some(([active]) => !active)).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: '关闭文字结果' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(interaction).toHaveBeenLastCalledWith(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it('Escape 关闭弹窗并回到放大按钮，不保存只读结果', async () => {
    const { user, fetchMock, save, change, interaction } = mountText();
    const trigger = await screen.findByRole('button', { name: expandLabel });
    const dialog = await openResult(user);
    expect(interaction).toHaveBeenLastCalledWith(true);
    // Ant Design Modal 使用浏览器 Escape 的 keyCode 判定键盘关闭。
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape', keyCode: 27 });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(interaction).toHaveBeenLastCalledWith(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it('弹窗打开时卸载组件会释放交互锁，不提交保存', async () => {
    const { user, unmount, fetchMock, save, change, interaction } = mountText();
    await openResult(user);
    expect(interaction).toHaveBeenLastCalledWith(true);
    unmount();
    expect(interaction).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it('加载未完成时没有放大入口，成功后才出现且不重复读取', async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((next) => {
      resolve = next;
    });
    const { fetchMock, loadState, save } = mountText({}, pending);
    expect(screen.getByRole('status')).toHaveTextContent('正在读取文字结果');
    expect(loadState).toHaveBeenLastCalledWith('loading');
    expect(screen.queryByRole('button', { name: expandLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => resolve(new Response(fullText)));
    expect(await screen.findByRole('button', { name: expandLabel })).toBeEnabled();
    expect(loadState).toHaveBeenLastCalledWith('ready');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it('读取失败时没有放大入口，失败不会自动再次请求或保存', async () => {
    const { fetchMock, loadState, save } = mountText(
      {},
      new Response('synthetic unavailable', { status: 503 }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('文字产物加载失败');
    expect(loadState).toHaveBeenLastCalledWith('error');
    expect(screen.queryByRole('button', { name: expandLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it('没有结果地址时不读取，也不显示放大入口', () => {
    const { fetchMock, loadState, save } = mountText({ url: '' });
    expect(screen.getByText('产物不存在或已失效')).toBeVisible();
    expect(loadState).toHaveBeenLastCalledWith('missing');
    expect(screen.queryByRole('button', { name: expandLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('已有资源查看器关闭 expandable 时仍显示正文，但没有二次放大入口', async () => {
    const { fetchMock, save } = mountText({ expandable: false });
    expect((await screen.findByLabelText('文字结果')).textContent).toBe(fullText);
    expect(screen.queryByRole('button', { name: expandLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
});
