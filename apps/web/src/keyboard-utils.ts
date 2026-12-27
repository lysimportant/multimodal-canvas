/**
 * 判断键盘事件是否来自自行处理键盘交互的控件，包括其内部文本和图标。
 *
 * @param target 键盘事件的原始目标；空目标或非元素目标不拦截。
 * @returns 按钮、链接、可编辑区域及 ARIA 菜单、列表及标签页控件返回 true，调用方应跳过画布快捷键。
 */
export function isCanvasShortcutTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('closest' in target)) return false;

  const element = target as HTMLElement;
  if (typeof element.closest !== 'function') return false;

  if (element.isContentEditable) return true;

  return Boolean(
    element.closest(
      'button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"]), ' +
        '[role="button"], [role="textbox"], [role="combobox"], ' +
        '[role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], ' +
        '[role="listbox"], [role="option"], [role="tab"], [role="tablist"], [role="tabpanel"]',
    ),
  );
}

/** 让编辑区、弹窗及当前焦点内有效的文字选区保留原生键盘操作。 */
export function shouldUseNativeTextShortcut(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase();
  if (!(event.ctrlKey || event.metaKey) || (key !== 'a' && key !== 'c' && key !== 'v')) {
    return false;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (
    event.defaultPrevented ||
    isCanvasShortcutTarget(target) ||
    target?.closest('[role="dialog"], .ant-modal')
  ) {
    return true;
  }
  if (key !== 'c' || target?.matches('.canvas-area, .react-flow__pane')) return false;

  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !selection.toString()) return false;
  const range = selection.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  return Boolean(
    ancestor.isConnected &&
    !element?.closest('[hidden], [aria-hidden="true"], [inert]') &&
    (target === document.body || target === document.documentElement || target?.contains(ancestor)),
  );
}
