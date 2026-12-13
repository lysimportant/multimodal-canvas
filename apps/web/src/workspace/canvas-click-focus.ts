type Size = { width: number; height: number };
type NodeBounds = Size & { x: number; y: number };

export const CLICK_FOCUS_ZOOM_THRESHOLD = 0.85;
const READABLE_ZOOM = 1;
const PREFERRED_ZOOM = 1.1;
const TITLE_SPACE = 28;

/** 为节点标题留出屏幕空间。节点放不下时，从左上开始显示，保持文字比例。 */
export function getCanvasClickFocus(bounds: NodeBounds, viewport: Size) {
  if (
    ![bounds.x, bounds.y].every(Number.isFinite) ||
    ![bounds.width, bounds.height, viewport.width, viewport.height].every(
      (value) => Number.isFinite(value) && value > 0,
    )
  ) {
    return;
  }

  const insetX = Math.min(24, viewport.width * 0.1);
  const insetY = Math.min(24, viewport.height * 0.1);
  const availableWidth = viewport.width - 2 * insetX;
  const availableHeight = viewport.height - 2 * insetY - TITLE_SPACE;
  if (availableHeight <= 0) return;

  const zoom = Math.max(
    READABLE_ZOOM,
    Math.min(PREFERRED_ZOOM, availableWidth / bounds.width, availableHeight / bounds.height),
  );

  return {
    x: bounds.x + Math.min(bounds.width, availableWidth / zoom) / 2,
    y: bounds.y + Math.min(bounds.height, availableHeight / zoom) / 2 - TITLE_SPACE / (2 * zoom),
    zoom,
  };
}
