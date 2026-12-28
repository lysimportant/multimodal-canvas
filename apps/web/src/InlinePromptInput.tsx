import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Textarea } from '@multimodal-canvas/ui';
import { useImeDraft } from './ime';

/** 编辑模型中的单个引用位置；只用于编辑器内部，不写入提示词正文。 */
export const INLINE_REFERENCE = '\uFFFC';

/** 紧跟不可编辑引用原子后的零宽空格占位，仅用于防止 Chromium/Windows 中文输入法吞掉首字母。 */
const INLINE_IME_GUARD = '\u200B';

function stripImeGuard(text: string): string {
  return text.replaceAll(INLINE_IME_GUARD, '');
}

function visibleTextLength(text: string): number {
  return stripImeGuard(text).length;
}

function rawOffsetForVisibleOffset(
  raw: string,
  visibleOffset: number,
  preferAfterGuard: boolean,
): number {
  let seen = 0;
  let index = 0;
  while (index < raw.length && seen < visibleOffset) {
    if (raw[index] !== INLINE_IME_GUARD) seen += 1;
    index += 1;
  }
  if (preferAfterGuard) {
    while (index < raw.length && raw[index] === INLINE_IME_GUARD) index += 1;
  }
  return index;
}

function isOnlyImeGuardPrefix(node: Node, offset: number): boolean {
  if (node.nodeType !== Node.TEXT_NODE || !node.previousSibling || !isAtom(node.previousSibling)) {
    return false;
  }
  if (offset <= 0) return false;
  const prefix = (node.textContent ?? '').slice(0, offset);
  return prefix.includes(INLINE_IME_GUARD) && stripImeGuard(prefix).length === 0;
}

/** 折叠光标落在引用原子边界或零宽占位之前时，将其规范化到可输入文本节点内部。 */
function normalizeCollapsedCaretAfterAtom(element: HTMLElement): void {
  const selection = element.ownerDocument.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode || !element.contains(selection.anchorNode)) {
    return;
  }
  const { anchorNode, anchorOffset } = selection;
  const place = (node: Node, offset: number) => {
    const range = element.ownerDocument.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  if (anchorNode === element && anchorOffset > 0) {
    const previous = element.childNodes[anchorOffset - 1];
    if (!previous || !isAtom(previous)) return;
    const next = element.childNodes[anchorOffset];
    if (next?.nodeType === Node.TEXT_NODE) {
      const raw = next.textContent ?? '';
      if (raw.startsWith(INLINE_IME_GUARD)) {
        place(next, rawOffsetForVisibleOffset(raw, 0, true));
      } else if (raw.length === 0) {
        next.textContent = INLINE_IME_GUARD;
        place(next, 1);
      } else {
        place(next, 0);
      }
      return;
    }
    const guard = element.ownerDocument.createTextNode(INLINE_IME_GUARD);
    element.insertBefore(guard, next ?? null);
    place(guard, 1);
    return;
  }
  if (
    anchorNode.nodeType === Node.TEXT_NODE &&
    anchorOffset === 0 &&
    anchorNode.previousSibling &&
    isAtom(anchorNode.previousSibling)
  ) {
    const raw = anchorNode.textContent ?? '';
    if (raw.startsWith(INLINE_IME_GUARD)) {
      place(anchorNode, rawOffsetForVisibleOffset(raw, 0, true));
    } else if (raw.length === 0) {
      anchorNode.textContent = INLINE_IME_GUARD;
      place(anchorNode, 1);
    }
  }
}

/** 富文本输入的光标接口，位置按普通文字 UTF-16 和每个引用一个字符计算。 */
export type InlinePromptInputHandle = {
  readonly element: HTMLDivElement | HTMLTextAreaElement | null;
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  focus: (options?: FocusOptions) => void;
  setSelectionRange: (start: number, end: number, caretTop?: number) => void;
  getBoundingClientRect: () => DOMRect;
  getCaretRect: (position: number) => DOMRect;
  scrollIntoView: (options?: ScrollIntoViewOptions) => void;
  isComposing: () => boolean;
};

/** 不可编辑引用原子的身份与实际媒体预览；正文不靠显示名识别资源。 */
export type InlinePromptAtom = { id: string; start: number; content: ReactNode; label: string };

/** 原生编辑后的引用身份和位置，用于区分相邻的同资源引用。 */
export type InlinePromptPosition = Pick<InlinePromptAtom, 'id' | 'start'>;

/** 输入内容由父层持久化，DOM 只负责原生选区、组合输入和引用占位。 */
type InlinePromptInputProps = {
  value: string;
  /** 撤销或外部文档替换时解除原生输入的迟到回填保护。 */
  resetKey?: number;
  atoms: readonly InlinePromptAtom[];
  onChange: (
    value: string,
    start: number,
    end: number,
    references?: InlinePromptPosition[],
  ) => void;
  onSelect: (pointer?: boolean) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onKeyUp: (event: KeyboardEvent<HTMLElement>) => void;
  /** 区分手动输入、粘贴和历史恢复，避免扫描已有正文打开资源查询。 */
  onInputIntent?: (inputType: string, data: string | null) => void;
  /** 粘贴纯文本前的可选转换回调；可用于提取结构化参数并返回清理后的正文。 */
  onTransformPastedText?: (pastedText: string, context: { isPromptEmpty: boolean }) => string;
  onScroll?: () => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  controls?: string;
  activeDescendant?: string;
  expanded?: boolean;
};

/** 判断元素是否为编辑器创建的引用原子；原子内部预览不计入正文长度。 */
function isAtom(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && node.hasAttribute('data-inline-reference');
}

function inlineBlockBreak(node: Node, text: string): string {
  return node instanceof HTMLElement &&
    ['DIV', 'P'].includes(node.tagName) &&
    node.nextSibling &&
    !text.endsWith('\n')
    ? '\n'
    : '';
}

/** 读取浏览器可编辑 DOM；文本化 HTML，不执行或保留粘贴的标签。 */
export function readInlinePrompt(element: Node): string {
  if (element instanceof HTMLTextAreaElement) return element.value;
  if (element instanceof HTMLElement && element.hasAttribute('data-inline-tail')) return '';
  if (isAtom(element)) return INLINE_REFERENCE;
  if (element.nodeType === Node.TEXT_NODE) return stripImeGuard(element.textContent ?? '');
  if (element instanceof HTMLBRElement) return '\n';
  return Array.from(element.childNodes)
    .map((node) => {
      const text = readInlinePrompt(node);
      return text + inlineBlockBreak(node, text);
    })
    .join('');
}

/** 把原生选区端点转换为编辑模型位置，引用内部点击吸附到原子边界。 */
function offsetAt(root: Node, target: Node, offset: number): number {
  let total = 0;
  let found = false;
  const visit = (node: Node) => {
    if (found) return;
    if (isAtom(node) && node.contains(target)) {
      total += offset > 0 ? 1 : 0;
      found = true;
    } else if (node === target) {
      total +=
        node.nodeType === Node.TEXT_NODE
          ? stripImeGuard(
              (node.textContent ?? '').slice(0, Math.min(offset, node.textContent?.length ?? 0)),
            ).length
          : Array.from(node.childNodes)
              .slice(0, offset)
              .reduce((sum, child) => {
                const text = readInlinePrompt(child);
                return sum + text.length + inlineBlockBreak(child, text).length;
              }, 0);
      found = true;
    } else if (node.contains(target)) {
      Array.from(node.childNodes).forEach(visit);
    } else {
      const text = readInlinePrompt(node);
      total += text.length + inlineBlockBreak(node, text).length;
    }
  };
  visit(root);
  return total;
}

function readCurrentSelection(element: HTMLElement): [number, number] | undefined {
  if (element instanceof HTMLTextAreaElement) return [element.selectionStart, element.selectionEnd];
  const selection = element.ownerDocument.getSelection();
  if (
    !selection?.anchorNode ||
    !selection.focusNode ||
    !element.contains(selection.anchorNode) ||
    !element.contains(selection.focusNode)
  )
    return undefined;
  const anchor = offsetAt(element, selection.anchorNode, selection.anchorOffset);
  const focus = offsetAt(element, selection.focusNode, selection.focusOffset);
  return [Math.min(anchor, focus), Math.max(anchor, focus)];
}

/** 将单字符原子位置映射到原生 DOM 边界，供选区和光标测量共用。 */
function locateInlinePosition(
  element: HTMLElement,
  position: number,
  preferTextAfterAtom = false,
): [Node, number] {
  let remaining = Math.max(0, position);
  let result: [Node, number] | undefined;
  const visit = (node: Node) => {
    if (result) return;
    if (node instanceof HTMLElement && node.hasAttribute('data-inline-tail')) return;
    if (isAtom(node) || node instanceof HTMLBRElement) {
      if (isAtom(node) && remaining === 1 && preferTextAfterAtom) {
        const next = node.nextSibling;
        if (next?.nodeType === Node.TEXT_NODE) {
          const raw = next.textContent ?? '';
          if (raw.startsWith(INLINE_IME_GUARD)) {
            result = [next, rawOffsetForVisibleOffset(raw, 0, true)];
            return;
          }
          if (raw.length > 0) {
            result = [next, 0];
            return;
          }
        }
      }
      const parent = node.parentNode!;
      const index = Array.from(parent.childNodes).indexOf(node as ChildNode);
      if (remaining <= 1) result = [parent, index + remaining];
      else remaining -= 1;
    } else if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? '';
      const length = visibleTextLength(raw);
      if (remaining <= length) {
        result = [node, rawOffsetForVisibleOffset(raw, remaining, preferTextAfterAtom)];
      } else {
        remaining -= length;
      }
    } else Array.from(node.childNodes).forEach(visit);
  };
  Array.from(element.childNodes).forEach(visit);
  return result ?? [element, element.childNodes.length];
}

/** 设置原生选区；原子按一个位置计数，折叠光标落在原子后的文本节点内以保护中文输入法。 */
export function selectInlinePrompt(element: HTMLElement, start: number, end = start): void {
  if (element instanceof HTMLTextAreaElement) {
    element.setSelectionRange(start, end);
    return;
  }
  const collapsed = start === end;
  const range = element.ownerDocument.createRange();
  const [startNode, startOffset] = locateInlinePosition(element, start, collapsed);
  const [endNode, endOffset] = locateInlinePosition(element, end, collapsed);
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = element.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** 测量指定插入位置，不改变焦点或选区；空行和测试环境回退到输入框内边距。 */
function measureCaret(element: HTMLElement, position: number): DOMRect {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const fallback = new DOMRect(
    rect.left + 12,
    rect.top + 10,
    1,
    parseFloat(style.lineHeight) || 22,
  );
  if (element instanceof HTMLTextAreaElement) {
    const mirror = document.createElement('div');
    for (const property of [
      'font',
      'line-height',
      'letter-spacing',
      'word-spacing',
      'text-indent',
      'text-align',
      'padding',
      'border',
      'box-sizing',
      'word-break',
      'overflow-wrap',
      'tab-size',
    ]) {
      mirror.style.setProperty(property, style.getPropertyValue(property));
    }
    Object.assign(mirror.style, {
      position: 'absolute',
      visibility: 'hidden',
      pointerEvents: 'none',
      left: '0',
      top: '0',
      width: `${element.offsetWidth}px`,
      height: `${element.offsetHeight}px`,
      whiteSpace: 'pre-wrap',
      overflow: 'hidden',
    });
    mirror.textContent = element.value.slice(0, position);
    const marker = document.createElement('span');
    marker.textContent = element.value.slice(position) || '\u200b';
    mirror.append(marker);
    element.parentElement?.append(mirror);
    const markerRect = marker.getClientRects()[0];
    const mirrorRect = mirror.getBoundingClientRect();
    const scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
    const scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    const result = markerRect
      ? new DOMRect(
          rect.left + markerRect.left - mirrorRect.left - element.scrollLeft * scaleX,
          rect.top + markerRect.top - mirrorRect.top - element.scrollTop * scaleY,
          1,
          markerRect.height,
        )
      : fallback;
    mirror.remove();
    return result;
  }
  const range = document.createRange();
  const [node, offset] = locateInlinePosition(element, position, true);
  range.setStart(node, offset);
  range.collapse(true);
  const caret = range.getBoundingClientRect?.();
  if (caret?.height) return caret;
  if (position > 0) {
    const [previous, previousOffset] = locateInlinePosition(element, position - 1);
    range.setStart(previous, previousOffset);
    const prior = range.getBoundingClientRect?.();
    if (prior?.height) return new DOMRect(prior.right, prior.top, 1, prior.height);
  }
  return fallback;
}

/** 脚本设置选区不会自动滚动。只移动输入框内部，避免带动画布、弹窗或页面。 */
function revealInlineCaret(element: HTMLElement, position: number, caretTop?: number) {
  if (!element.clientHeight || element.scrollHeight <= element.clientHeight) return;
  const bounds = element.getBoundingClientRect();
  if (!bounds.height) return;
  const scale = bounds.height / element.offsetHeight;
  const caret = measureCaret(element, position);
  const top = caret.top - bounds.top;
  const min = (element.clientTop + 8) * scale;
  const max = Math.max(min, min + (element.clientHeight - 16) * scale - caret.height);
  const target = Math.max(min, Math.min(max, caretTop ?? top));
  if (Math.abs(top - target) >= scale) element.scrollTop += (top - target) / scale;
}

/** 按真实 DOM 读取保留下来的原子身份，避免文本差分把相邻引用误认为另一处。 */
function readReferencePositions(element: HTMLElement): InlinePromptPosition[] {
  const references: InlinePromptPosition[] = [];
  let position = 0;
  const visit = (node: Node) => {
    if (isAtom(node)) {
      references.push({ id: node.dataset.inlineReference!, start: position });
      position += 1;
    } else if (node.nodeType === Node.TEXT_NODE || node instanceof HTMLBRElement) {
      position += readInlinePrompt(node).length;
    } else {
      for (const child of node.childNodes) {
        visit(child);
        if (child instanceof HTMLElement && ['DIV', 'P'].includes(child.tagName)) {
          position += inlineBlockBreak(child, readInlinePrompt(child)).length;
        }
      }
    }
  };
  visit(element);
  return references;
}

function readClipboardText(
  current: string,
  start: number,
  end: number,
  references: InlinePromptPosition[],
  atoms: readonly InlinePromptAtom[],
): string {
  const labels = new Map(atoms.map(({ id, label }) => [id, label]));
  let text = '';
  let from = start;
  for (const reference of references) {
    if (reference.start < start || reference.start >= end) continue;
    const label = labels.get(reference.id);
    text += current.slice(from, reference.start);
    if (label) text += label.startsWith('@') ? label : `@${label}`;
    from = reference.start + 1;
  }
  return stripImeGuard(text + current.slice(from, end)).replaceAll(INLINE_REFERENCE, '');
}

/**
 * 真正参与排版的富文本输入。原生编辑区独占 DOM，React 通过 portal 管理引用预览。
 * 组合输入期间不重建 DOM；外部更新仅在输入结束后应用。粘贴始终采用纯文字。
 */
export const InlinePromptInput = forwardRef<InlinePromptInputHandle, InlinePromptInputProps>(
  function InlinePromptInput(
    {
      value,
      resetKey,
      atoms,
      onChange,
      onSelect,
      onKeyDown,
      onKeyUp,
      onInputIntent,
      onTransformPastedText,
      onScroll,
      disabled,
      placeholder,
      ariaLabel,
      controls,
      activeDescendant,
      expanded,
    },
    forwardedRef,
  ) {
    const elementRef = useRef<HTMLDivElement | HTMLTextAreaElement>(null);
    const richRef = useRef(false);
    const restoreFocusRef = useRef(false);
    if (atoms.length && !richRef.current) {
      restoreFocusRef.current = document.activeElement === elementRef.current;
      richRef.current = true;
    }
    const composingRef = useRef(false);
    const selectionRef = useRef<[number, number]>([value.length, value.length]);
    const pendingSelectionRef = useRef<[number, number] | null>(null);
    const nativeIme = useImeDraft<HTMLTextAreaElement>({
      value,
      resetKey,
      onCommit: (next) => {
        const element = elementRef.current;
        if (!(element instanceof HTMLTextAreaElement)) return;
        selectionRef.current = [element.selectionStart, element.selectionEnd];
        onChange(next, ...selectionRef.current);
      },
    });
    const holdersRef = useRef(new Map<string, HTMLElement>());
    const holders = useMemo(
      () =>
        atoms.map((atom) => {
          let holder = holdersRef.current.get(atom.id);
          if (!holder) {
            holder = document.createElement('span');
            holder.contentEditable = 'false';
            holder.className = 'resource-mention-inline';
            holder.dataset.inlineReference = atom.id;
            holder.dataset.mentionId = atom.id;
            holder.setAttribute('role', 'img');
            holdersRef.current.set(atom.id, holder);
          }
          holder.setAttribute('aria-label', `引用 ${atom.label}`);
          holder.title = atom.label;
          return { atom, holder };
        }),
      [atoms],
    );

    const selection = (): [number, number] => {
      const element = elementRef.current;
      // 焦点在弹层时，编辑命令仍可使用最后保存的位置。
      if (element) selectionRef.current = readCurrentSelection(element) ?? selectionRef.current;
      return selectionRef.current;
    };
    useImperativeHandle(forwardedRef, () => ({
      get element() {
        return elementRef.current;
      },
      get value() {
        return elementRef.current ? readInlinePrompt(elementRef.current) : value;
      },
      get selectionStart() {
        return selection()[0];
      },
      get selectionEnd() {
        return selection()[1];
      },
      focus: (options) => elementRef.current?.focus(options),
      setSelectionRange: (start, end, caretTop) => {
        selectionRef.current = [start, end];
        const element = elementRef.current;
        if (!element || composingRef.current) return;
        selectInlinePrompt(element, start, end);
        if (start === end && element.ownerDocument.activeElement === element)
          revealInlineCaret(element, start, caretTop);
      },
      getBoundingClientRect: () => elementRef.current!.getBoundingClientRect(),
      getCaretRect: (position) => measureCaret(elementRef.current!, position),
      scrollIntoView: (options) => elementRef.current?.scrollIntoView?.(options),
      isComposing: () =>
        elementRef.current instanceof HTMLTextAreaElement
          ? nativeIme.isComposing()
          : composingRef.current,
    }));

    useLayoutEffect(() => {
      const element = elementRef.current;
      if (!element || composingRef.current) return;
      if (element instanceof HTMLTextAreaElement) return;
      const focused = element.ownerDocument.activeElement === element;
      const currentSelection = pendingSelectionRef.current ?? selection();
      const currentIds = Array.from(element.querySelectorAll('[data-inline-reference]')).map(
        (node) => (node as HTMLElement).dataset.inlineReference,
      );
      if (
        readInlinePrompt(element) !== value ||
        JSON.stringify(currentIds) !== JSON.stringify(atoms.map((atom) => atom.id))
      ) {
        const fragment = document.createDocumentFragment();
        let from = 0;
        holders.forEach(({ atom, holder }, index) => {
          const before = value.slice(from, atom.start);
          const needsGuard = index > 0 && (before.length === 0 || before.startsWith('\n'));
          if (needsGuard) {
            fragment.append(document.createTextNode(`${INLINE_IME_GUARD}${before}`));
          } else if (before.length > 0) {
            fragment.append(document.createTextNode(before));
          }
          fragment.append(holder);
          from = atom.start + 1;
        });
        const tailText = value.slice(from);
        if (holders.length > 0 && (tailText.length === 0 || tailText.startsWith('\n'))) {
          fragment.append(document.createTextNode(`${INLINE_IME_GUARD}${tailText}`));
        } else if (tailText.length > 0) {
          fragment.append(document.createTextNode(tailText));
        }
        // 尾部换行需要一个空行占位，否则 Chromium 会把后续输入折回换行之前。
        if (value.endsWith('\n')) {
          const tail = document.createElement('br');
          tail.dataset.inlineTail = '';
          fragment.append(tail);
        }
        element.replaceChildren(fragment);
        if (focused) selectInlinePrompt(element, ...currentSelection);
      }
      if (restoreFocusRef.current) {
        element.focus({ preventScroll: true });
        selectInlinePrompt(element, ...selectionRef.current);
        restoreFocusRef.current = false;
      }
      if (pendingSelectionRef.current) {
        selectionRef.current = pendingSelectionRef.current;
        if (focused) {
          selectInlinePrompt(element, ...selectionRef.current);
          revealInlineCaret(element, selectionRef.current[1]);
        }
        pendingSelectionRef.current = null;
      }
      const active = new Set(atoms.map((atom) => atom.id));
      for (const id of holdersRef.current.keys())
        if (!active.has(id)) holdersRef.current.delete(id);
    }, [value, atoms, holders]);

    const emit = () => {
      const element = elementRef.current;
      if (!element || composingRef.current || disabled) return;
      const [start, end] = selection();
      onChange(readInlinePrompt(element), start, end, readReferencePositions(element));
    };
    const insertText = (text: string) => {
      const element = elementRef.current;
      if (!element) return;
      const [start, end] = selection();
      const current = readInlinePrompt(element);
      const next = current.slice(0, start) + text + current.slice(end);
      selectionRef.current = [start + text.length, start + text.length];
      pendingSelectionRef.current = selectionRef.current;
      const references = atoms
        .filter((atom) => atom.start < start || atom.start >= end)
        .map((atom) => ({
          id: atom.id,
          start: atom.start >= end ? atom.start + text.length - (end - start) : atom.start,
        }));
      onChange(next, ...selectionRef.current, references);
    };
    const removeRange = (
      start: number,
      end: number,
      positions: readonly InlinePromptPosition[] = atoms,
    ) => {
      const element = elementRef.current;
      if (!element || start >= end) return;
      const current = readInlinePrompt(element);
      const next = current.slice(0, start) + current.slice(end);
      selectionRef.current = [start, start];
      pendingSelectionRef.current = selectionRef.current;
      const references = positions
        .filter((atom) => atom.start < start || atom.start >= end)
        .map((atom) => ({
          id: atom.id,
          start: atom.start >= end ? atom.start - (end - start) : atom.start,
        }));
      onChange(next, start, start, references);
    };
    const copySelection = (event: ClipboardEvent<HTMLDivElement>, cut = false) => {
      event.preventDefault();
      if (!event.clipboardData || (cut && disabled)) return;
      const element = event.currentTarget;
      const range = readCurrentSelection(element);
      if (!range || range[0] === range[1]) return;
      const [start, end] = range;
      const current = readInlinePrompt(element);
      const positions = readReferencePositions(element);
      event.clipboardData.setData(
        'text/plain',
        readClipboardText(current, start, end, positions, atoms),
      );
      if (cut) removeRange(start, end, positions);
    };
    // 普通提示词使用组件库文本域；首次插入引用后保持富文本输入，避免删光时切换焦点。
    if (!richRef.current)
      return (
        <Textarea
          ref={(element) => {
            elementRef.current = element;
          }}
          rows={4}
          {...nativeIme.bind}
          onChange={(event) => {
            const input = event.nativeEvent as InputEvent;
            if (input.inputType?.startsWith('history') || input.inputType === 'insertFromDrop')
              onInputIntent?.(input.inputType, input.data);
            if (input.inputType === 'insertText' && input.data === '@')
              onInputIntent?.('insertTextCommitted', input.data);
            nativeIme.bind.onChange(event);
          }}
          onBeforeInput={(event) => {
            const input = event.nativeEvent as InputEvent;
            onInputIntent?.(input.inputType || 'insertText', input.data);
          }}
          onPaste={(event) => {
            onInputIntent?.('insertFromPaste', null);
            if (!onTransformPastedText || disabled) return;
            const pasted = event.clipboardData?.getData('text/plain') ?? '';
            const target = event.currentTarget;
            const start = target.selectionStart ?? 0;
            const end = target.selectionEnd ?? start;
            const remaining = target.value.slice(0, start) + target.value.slice(end);
            const transformed = onTransformPastedText(pasted, {
              isPromptEmpty: remaining.trim().length === 0,
            });
            if (transformed === pasted) return;
            event.preventDefault();
            const nextValue = target.value.slice(0, start) + transformed + target.value.slice(end);
            const nextCaret = start + transformed.length;
            selectionRef.current = [nextCaret, nextCaret];
            nativeIme.syncValue(nextValue);
            onChange(nextValue, nextCaret, nextCaret);
            requestAnimationFrame(() => {
              const active = elementRef.current;
              if (
                active instanceof HTMLTextAreaElement &&
                active.ownerDocument.activeElement === active
              ) {
                active.setSelectionRange(nextCaret, nextCaret);
              }
            });
          }}
          onCompositionEnd={(event) => {
            onInputIntent?.('insertCompositionText', event.data);
            nativeIme.bind.onCompositionEnd(event);
          }}
          aria-label={ariaLabel}
          aria-controls={controls}
          aria-expanded={expanded}
          aria-autocomplete={expanded ? 'list' : undefined}
          aria-activedescendant={activeDescendant}
          placeholder={placeholder}
          className="resource-mention-input"
          disabled={disabled}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onSelect={() => onSelect()}
          onMouseUp={() => onSelect(true)}
          onScroll={onScroll}
        />
      );
    return (
      <>
        <div
          ref={(element) => {
            elementRef.current = element;
          }}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-disabled={disabled || undefined}
          aria-controls={controls}
          aria-expanded={expanded}
          aria-autocomplete={expanded ? 'list' : undefined}
          aria-activedescendant={activeDescendant}
          data-placeholder={placeholder}
          className="resource-mention-input"
          contentEditable={!disabled}
          suppressContentEditableWarning
          spellCheck={false}
          onInput={(event) => {
            const input = event.nativeEvent as InputEvent;
            if (input.inputType?.startsWith('history') || input.inputType === 'insertFromDrop')
              onInputIntent?.(input.inputType, input.data);
            if (input.inputType === 'insertText' && input.data === '@')
              onInputIntent?.('insertTextCommitted', input.data);
            emit();
          }}
          onBeforeInput={(event) => {
            const input = event.nativeEvent as InputEvent;
            onInputIntent?.(input.inputType || 'insertText', input.data);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            onInputIntent?.('insertCompositionText', event.data);
            composingRef.current = false;
            emit();
          }}
          onBlur={() => {
            if (composingRef.current) {
              composingRef.current = false;
              emit();
            }
          }}
          onSelect={() => {
            if (!composingRef.current && !disabled && elementRef.current)
              normalizeCollapsedCaretAfterAtom(elementRef.current);
            selection();
            if (!composingRef.current) onSelect();
          }}
          onMouseUp={() => {
            if (!composingRef.current && !disabled && elementRef.current)
              normalizeCollapsedCaretAfterAtom(elementRef.current);
            selection();
            if (!composingRef.current) onSelect(true);
          }}
          onKeyUp={onKeyUp}
          onKeyDown={(event) => {
            onKeyDown(event);
            if (
              !event.defaultPrevented &&
              !disabled &&
              !event.nativeEvent.isComposing &&
              !composingRef.current
            ) {
              const element = elementRef.current;
              const nativeSelection = element?.ownerDocument.getSelection();
              if (
                element &&
                nativeSelection?.isCollapsed &&
                nativeSelection.anchorNode &&
                isOnlyImeGuardPrefix(nativeSelection.anchorNode, nativeSelection.anchorOffset)
              ) {
                const pos = offsetAt(
                  element,
                  nativeSelection.anchorNode,
                  nativeSelection.anchorOffset,
                );
                if (event.key === 'Backspace' && pos > 0) {
                  event.preventDefault();
                  removeRange(pos - 1, pos);
                  return;
                }
                if (
                  event.key === 'ArrowLeft' &&
                  !event.shiftKey &&
                  !event.altKey &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  pos > 0
                ) {
                  event.preventDefault();
                  selectionRef.current = [pos - 1, pos - 1];
                  selectInlinePrompt(element, pos - 1, pos - 1);
                  return;
                }
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                insertText('\n');
              }
            }
          }}
          onPaste={(event) => {
            onInputIntent?.('insertFromPaste', null);
            event.preventDefault();
            if (!disabled) {
              const raw = event.clipboardData
                .getData('text/plain')
                .replaceAll(INLINE_REFERENCE, '')
                .replaceAll(INLINE_IME_GUARD, '');
              let next = raw;
              if (onTransformPastedText && elementRef.current) {
                const [start, end] = selection();
                const current = readInlinePrompt(elementRef.current);
                const remaining = (current.slice(0, start) + current.slice(end)).replaceAll(
                  INLINE_REFERENCE,
                  '',
                );
                const hasMentionOutsideSelection = atoms.some(
                  (atom) => atom.start < start || atom.start >= end,
                );
                next = onTransformPastedText(raw, {
                  isPromptEmpty: remaining.trim().length === 0 && !hasMentionOutsideSelection,
                });
              }
              insertText(next);
            }
          }}
          onCopy={copySelection}
          onCut={(event) => copySelection(event, true)}
          onScroll={onScroll}
        />
        {holders.map(({ atom, holder }) => createPortal(atom.content, holder, atom.id))}
      </>
    );
  },
);
