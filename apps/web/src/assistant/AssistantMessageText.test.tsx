import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AssistantMessageText } from './AssistantMessageText';

afterEach(cleanup);

describe('AssistantMessageText', () => {
  it('renders complete bold and code spans and preserves the original newlines', () => {
    const { container } = render(
      <AssistantMessageText text={'请 **检查\n`node_id`**。\r\n`**保持字面值**` 和 ``a`b``'} />,
    );

    expect(container.querySelector('strong')?.textContent).toBe('检查\nnode_id');
    expect(Array.from(container.querySelectorAll('code'), (span) => span.textContent)).toEqual([
      'node_id',
      '**保持字面值**',
      'a`b',
    ]);
    expect(container.textContent).toBe('请 检查\nnode_id。\r\n**保持字面值** 和 a`b');
  });

  it('leaves raw HTML and fenced code literal, including an unfinished fence', () => {
    const literal = [
      '<strong>原始 HTML</strong>',
      '```ts',
      '**保留加粗字符** 与 `保留反引号`',
      '```',
      '~~~',
      '**尚未结束的代码块**',
    ].join('\n');
    const { container } = render(<AssistantMessageText text={literal} />);

    expect(container.textContent).toBe(literal);
    expect(container.querySelector('strong, code')).toBeNull();
  });

  it('formats only completed code blocks and keeps their contents literal', () => {
    const text = [
      '**示例**',
      '~~~html',
      '<img> **原样**',
      '~~~',
      '未完成',
      '```ts',
      'const a = 1',
    ].join('\r\n');
    const { container } = render(<AssistantMessageText text={text} formatCode />);
    expect(container.querySelectorAll('pre')).toHaveLength(1);
    expect(container.querySelector('pre code')?.textContent).toBe('<img> **原样**');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('strong')?.textContent).toBe('示例');
    expect(container.textContent).toContain('```ts\r\nconst a = 1');
  });

  it('keeps incomplete streaming markers visible until they close', () => {
    const { container, rerender } = render(<AssistantMessageText text={'**正文\n`变量'} />);
    expect(container.textContent).toBe('**正文\n`变量');
    expect(container.querySelector('strong, code')).toBeNull();

    rerender(<AssistantMessageText text={'**正文**\n`变量`'} />);
    expect(container.querySelector('strong')?.textContent).toBe('正文');
    expect(container.querySelector('code')?.textContent).toBe('变量');
  });
});
