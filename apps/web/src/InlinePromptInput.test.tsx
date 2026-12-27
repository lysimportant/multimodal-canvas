import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  INLINE_REFERENCE,
  InlinePromptInput,
  readInlinePrompt,
  selectInlinePrompt,
  type InlinePromptAtom,
} from './InlinePromptInput';

afterEach(cleanup);

/** 创建确定身份与模型位置的测试原子，预览文字不会计入正文。 */
function atom(id: string, start: number): InlinePromptAtom {
  return {
    id,
    start,
    label: id,
    content: <span data-testid={`atom-${id}`}>{id}</span>,
  };
}

describe('InlinePromptInput', () => {
  it('按一个 U+FFFC 位置读取内联原子，并保留普通文字和换行', () => {
    const root = document.createElement('div');
    root.innerHTML = '<div>前<br>后</div>';
    const inline = document.createElement('span');
    inline.setAttribute('data-inline-reference', 'asset-1');
    root.firstElementChild!.insertBefore(inline, root.firstElementChild!.lastChild);

    expect(readInlinePrompt(root)).toBe(`前\n${INLINE_REFERENCE}后`);
  });

  it('把模型位置映射到原生选区，并避免把光标放进原子内部', () => {
    const root = document.createElement('div');
    const before = document.createTextNode('前');
    const inline = document.createElement('span');
    inline.setAttribute('data-inline-reference', 'asset-1');
    inline.textContent = '缩略图';
    const after = document.createTextNode('后');
    root.append(before, inline, after);
    document.body.append(root);

    selectInlinePrompt(root, 1);
    let selection = document.getSelection()!;
    expect(selection.anchorNode?.textContent).toBe('前');
    expect(selection.anchorOffset).toBe(1);
    expect(selection.isCollapsed).toBe(true);

    selectInlinePrompt(root, 1, 2);
    selection = document.getSelection()!;
    expect(selection.anchorNode?.textContent).toBe('前');
    expect(selection.anchorOffset).toBe(1);
    expect(selection.focusNode).toBe(root);
    expect(selection.focusOffset).toBe(2);
    root.remove();
  });

  it('首次插入原子后切换到 contentEditable，并向父层报告原子身份', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <InlinePromptInput
        value="前"
        atoms={[]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );

    const textarea = screen.getByRole('textbox', { name: '提示词' });
    expect(textarea.tagName).toBe('TEXTAREA');
    rerender(
      <InlinePromptInput
        value={`前${INLINE_REFERENCE}后`}
        atoms={[atom('asset-1', 1)]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );

    const rich = screen.getByRole('textbox', { name: '提示词' });
    expect(rich).toHaveAttribute('contenteditable', 'true');
    expect(rich.querySelector('[data-inline-reference="asset-1"]')).toBeInTheDocument();
    expect(readInlinePrompt(rich)).toBe(`前${INLINE_REFERENCE}后`);

    const textNode = Array.from(rich.childNodes).find(
      (node): node is Text => node.nodeType === Node.TEXT_NODE && node.textContent === '后',
    );
    expect(textNode).toBeDefined();
    textNode!.textContent = '后文';
    fireEvent.input(rich);
    expect(onChange).toHaveBeenLastCalledWith(
      `前${INLINE_REFERENCE}后文`,
      expect.any(Number),
      expect.any(Number),
      [{ id: 'asset-1', start: 1 }],
    );
  });

  it('富文本粘贴只插入纯文字，并去掉外部 U+FFFC 标记', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={`前${INLINE_REFERENCE}后`}
        atoms={[atom('asset-1', 1)]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    selectInlinePrompt(rich, 2);
    const clipboardData = {
      getData: (type: string) => (type === 'text/plain' ? `新${INLINE_REFERENCE}字` : ''),
    };
    fireEvent.paste(rich, { clipboardData });

    expect(onChange).toHaveBeenLastCalledWith(`前${INLINE_REFERENCE}新字后`, 4, 4, [
      { id: 'asset-1', start: 1 },
    ]);
  });

  it('富文本组合输入期间保留草稿和引用身份，旧父值不覆盖正在输入的中文', () => {
    const onChange = vi.fn();
    const props = {
      value: `前${INLINE_REFERENCE}后`,
      atoms: [atom('asset-1', 1)],
      onChange,
      onSelect: vi.fn(),
      onKeyDown: vi.fn(),
      onKeyUp: vi.fn(),
      ariaLabel: '提示词',
    };
    const view = render(<InlinePromptInput {...props} />);
    const rich = screen.getByRole('textbox', { name: '提示词' });
    const tail = rich.lastChild!;

    fireEvent.compositionStart(rich);
    tail.textContent = '后zhong wen';
    fireEvent.input(rich);
    view.rerender(<InlinePromptInput {...props} atoms={[atom('asset-1', 1)]} />);

    expect(readInlinePrompt(rich)).toBe(`前${INLINE_REFERENCE}后zhong wen`);
    expect(onChange).not.toHaveBeenCalled();
    expect(rich.querySelector('[data-inline-reference="asset-1"]')).toBeInTheDocument();

    tail.textContent = '后中文';
    fireEvent.compositionEnd(rich);

    expect(readInlinePrompt(rich)).toBe(`前${INLINE_REFERENCE}后中文`);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      `前${INLINE_REFERENCE}后中文`,
      expect.any(Number),
      expect.any(Number),
      [{ id: 'asset-1', start: 1 }],
    );
  });

  it('引用原子后插入零宽占位并将折叠光标落入文本节点，避免中文输入法首字母直出', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={INLINE_REFERENCE}
        atoms={[atom('asset-1', 0)]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    const guard = rich.lastChild;
    expect(guard?.nodeType).toBe(Node.TEXT_NODE);
    expect(guard?.textContent).toBe('\u200B');
    expect(readInlinePrompt(rich)).toBe(INLINE_REFERENCE);

    selectInlinePrompt(rich, 1);
    const selection = document.getSelection()!;
    expect(selection.isCollapsed).toBe(true);
    expect(selection.anchorNode).toBe(guard);
    expect(selection.anchorOffset).toBe(1);

    fireEvent.compositionStart(rich);
    guard!.textContent = '\u200Bda';
    fireEvent.input(rich);
    expect(onChange).not.toHaveBeenCalled();

    guard!.textContent = '\u200B打';
    selectInlinePrompt(rich, 2);
    fireEvent.compositionEnd(rich);
    expect(readInlinePrompt(rich)).toBe(`${INLINE_REFERENCE}打`);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(`${INLINE_REFERENCE}打`, 2, 2, [
      { id: 'asset-1', start: 0 },
    ]);
  });

  it('原子后零宽占位支持一次 Backspace 删除原子及一次 ArrowLeft 移到原子前', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={INLINE_REFERENCE}
        atoms={[atom('asset-1', 0)]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    selectInlinePrompt(rich, 1);

    fireEvent.keyDown(rich, { key: 'ArrowLeft' });
    let selection = document.getSelection()!;
    expect(selection.isCollapsed).toBe(true);
    expect(selection.anchorNode).toBe(rich);
    expect(selection.anchorOffset).toBe(0);

    selectInlinePrompt(rich, 1);
    fireEvent.keyDown(rich, { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('', 0, 0, []);
  });

  it('复制与粘贴会剥离内部零宽占位字符', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={INLINE_REFERENCE}
        atoms={[atom('asset-1', 0)]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    const setData = vi.fn();
    document.getSelection()!.selectAllChildren(rich);
    fireEvent.copy(rich, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '@asset-1');

    setData.mockClear();
    selectInlinePrompt(rich, 1);
    fireEvent.copy(rich, { clipboardData: { setData } });
    expect(setData).not.toHaveBeenCalled();

    fireEvent.paste(rich, {
      clipboardData: {
        getData: (type: string) => (type === 'text/plain' ? '\u200B你好\u200B' : ''),
      },
    });
    expect(onChange).toHaveBeenLastCalledWith(`${INLINE_REFERENCE}你好`, 3, 3, [
      { id: 'asset-1', start: 0 },
    ]);
  });

  it('反向跨选时依次复制正文、换行和引用显示名', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={`开头${INLINE_REFERENCE}\n中${INLINE_REFERENCE}结尾`}
        atoms={[
          { ...atom('asset-1', 2), label: '主角' },
          { ...atom('asset-2', 5), label: '@背景' },
        ]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    document.getSelection()!.setBaseAndExtent(rich.lastChild!, 1, rich.firstChild!, 1);
    const setData = vi.fn();
    fireEvent.copy(rich, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '头@主角\n中@背景结');
    expect(onChange).not.toHaveBeenCalled();

    setData.mockClear();
    selectInlinePrompt(rich, 6, 8);
    fireEvent.copy(rich, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '结尾');
  });

  it('原生编辑尚未同步时按真实 DOM 位置与段间换行复制', () => {
    render(
      <InlinePromptInput
        value={`前${INLINE_REFERENCE}后`}
        atoms={[{ ...atom('asset-1', 1), label: '主角' }]}
        onChange={vi.fn()}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    const firstLine = document.createElement('div');
    firstLine.textContent = '第一行';
    const secondLine = document.createElement('div');
    secondLine.append(...Array.from(rich.childNodes));
    rich.append(firstLine, secondLine);
    document.getSelection()!.setBaseAndExtent(firstLine.firstChild!, 2, secondLine.lastChild!, 1);

    const setData = vi.fn();
    fireEvent.copy(rich, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '行\n前@主角后');
  });

  it('普通文本域保留浏览器的原生复制和剪切', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value="正文"
        atoms={[]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const textarea = screen.getByRole('textbox', { name: '提示词' }) as HTMLTextAreaElement;
    textarea.setSelectionRange(0, 2);
    const setData = vi.fn();
    expect(fireEvent.copy(textarea, { clipboardData: { setData } })).toBe(true);
    expect(fireEvent.cut(textarea, { clipboardData: { setData } })).toBe(true);
    expect(setData).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('剪切仅删除本次有效选区，并保留边界上的其他引用', () => {
    const onChange = vi.fn();
    render(
      <InlinePromptInput
        value={`前${INLINE_REFERENCE}中${INLINE_REFERENCE}后`}
        atoms={[
          { ...atom('asset-1', 1), label: '主角' },
          { ...atom('asset-2', 3), label: '背景' },
        ]}
        onChange={onChange}
        onSelect={vi.fn()}
        onKeyDown={vi.fn()}
        onKeyUp={vi.fn()}
        ariaLabel="提示词"
      />,
    );
    const rich = screen.getByRole('textbox', { name: '提示词' });
    const setData = vi.fn();
    selectInlinePrompt(rich, 1, 3);
    fireEvent.mouseUp(rich);
    document.getSelection()!.removeAllRanges();
    fireEvent.cut(rich, { clipboardData: { setData } });
    expect(setData).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    selectInlinePrompt(rich, 1, 3);
    fireEvent.cut(rich, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', '@主角中');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(`前${INLINE_REFERENCE}后`, 1, 1, [
      { id: 'asset-2', start: 1 },
    ]);
  });
});
