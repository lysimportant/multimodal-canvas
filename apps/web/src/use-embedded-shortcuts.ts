import { useEffect } from 'react';

import { isImeKeyboardEvent } from './ime';
import { PUBLIC_API_CATALOG_URL } from './workspace/contracts';

const catalog = new URL(PUBLIC_API_CATALOG_URL);
const newApiOrigin = catalog.protocol === 'https:' ? catalog.origin : undefined;

/** 保留父页确认的放大状态，仅接管与嵌入布局有关的按键。 */
export function useEmbeddedShortcuts(parent?: Window) {
  useEffect(() => {
    if (!parent || !newApiOrigin) return;
    const origin = newApiOrigin;
    let expanded = false;

    const receiveLayout = (event: MessageEvent<unknown>) => {
      if (event.origin !== origin || event.source !== parent) return;
      const data = event.data;
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        !Object.hasOwn(data, 'type') ||
        Object.keys(data).length !== 1
      )
        return;
      const { type } = data as { type: unknown };
      if (type === 'newapi:expanded') expanded = true;
      if (type === 'newapi:restored') expanded = false;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.shiftKey || isImeKeyboardEvent(event)) return;
      const expand = event.ctrlKey && event.key === 'Enter';
      const restore = !event.ctrlKey && event.key === 'Escape';
      if (!expand && !restore) return;
      if (expand || expanded) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      // 父页可能已放大但确认尚未送达，仍可发送幂等的还原请求。
      if (!event.repeat)
        parent.postMessage({ type: expand ? 'canvas:expand' : 'canvas:restore' }, origin);
    };

    window.addEventListener('message', receiveLayout);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('message', receiveLayout);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [parent]);
}
