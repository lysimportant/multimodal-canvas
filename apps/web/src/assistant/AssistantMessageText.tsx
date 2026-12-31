import { Fragment, memo, useEffect, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

function CodeBlock({ source, language }: { source: string; language: string }) {
  const [status, setStatus] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(undefined), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(source);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };
  return (
    <div className="assistant-code">
      <header>
        <span>{language || '代码'}</span>
        <button type="button" aria-label="复制代码" onClick={() => void copy()}>
          {status === 'copied' ? <Check size={13} /> : <Copy size={13} />}
          {status === 'copied' ? '已复制' : status === 'failed' ? '请手动复制' : '复制代码'}
        </button>
      </header>
      <pre tabIndex={0}>
        <code>{source}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let bold: { start: number; children: ReactNode[] } | undefined;
  let offset = 0;

  // Match code before visiting any delimiter it contains.
  for (const match of text.matchAll(
    /(?<![\\`])(`+)(?!`)(.+?)(?<!`)\1(?!`)|(?<![\\*])\*\*(?!\*)/g,
  )) {
    const index = match.index;
    const target = bold?.children ?? parts;
    target.push(text.slice(offset, index));
    if (match[1]) {
      target.push(<code key={index}>{match[2]}</code>);
    } else if (bold && /\S/.test(text[index - 1] ?? '')) {
      parts.push(<strong key={bold.start}>{bold.children}</strong>);
      bold = undefined;
    } else if (!bold && /\S/.test(text[index + 2] ?? '')) {
      bold = { start: index, children: [] };
    } else {
      target.push(match[0]);
    }
    offset = index + match[0].length;
  }

  if (bold) parts.push('**', ...bold.children);
  parts.push(text.slice(offset));
  return parts;
}

export const AssistantMessageText = memo(function AssistantMessageText({
  text,
  formatCode = false,
}: {
  text: string;
  formatCode?: boolean;
}) {
  const parts: ReactNode[] = [];
  let prose = '';
  let fence: string | undefined;
  let opener = '';
  let literal = '';
  let language = '';
  const flushProse = () => {
    if (prose) {
      parts.push(<Fragment key={parts.length}>{renderInline(prose)}</Fragment>);
      prose = '';
    }
  };

  for (const line of text.split(/(?<=\n)/)) {
    const [, marker, suffix = ''] = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line) ?? [];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) {
        parts.push(
          formatCode ? (
            <CodeBlock
              key={parts.length}
              source={literal.replace(/\r?\n$/, '')}
              language={language}
            />
          ) : (
            opener + literal + line
          ),
        );
        fence = undefined;
      } else literal += line;
    } else if (marker && (marker[0] === '~' || !suffix.includes('`'))) {
      flushProse();
      fence = marker;
      opener = line;
      literal = '';
      language = suffix.trim().split(/\s/)[0]?.slice(0, 24) ?? '';
    } else if (line.trim()) {
      prose += line;
    } else {
      flushProse();
      parts.push(line);
    }
  }
  if (fence) parts.push(opener + literal);
  flushProse();
  return parts;
});
