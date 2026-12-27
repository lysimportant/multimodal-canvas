type Size = { width: number; height: number };
type NodeBounds = Size & { x: number; y: number };

export const AUTO_FOCUS_MAX_ZOOM = 0.9;
export const CANVAS_MAX_ZOOM = Number.POSITIVE_INFINITY;
const MIN_READABLE_ZOOM = 0.5;
const TOP_CLEARANCE = 88;
const BOTTOM_EDITOR_MAX_HEIGHT = 430;

/**
 * 聚焦节点时将节点置于视口中上部，下方留出提示词输入框空间避免堆叠，
 * 同时左右保留余量以便看到相邻节点，且自动缩放不超过 90%。
 */
export function getCanvasClickFocus(bounds: NodeBounds, viewport: Size) {
  if (
    ![bounds.x, bounds.y].every(Number.isFinite) ||
    ![bounds.width, bounds.height, viewport.width, viewport.height].every(
      (value) => Number.isFinite(value) && value > 0,
    )
  ) {
    return;
  }

  const bottomClearance = Math.min(viewport.height * 0.52, BOTTOM_EDITOR_MAX_HEIGHT);
  const availableWidth = viewport.width * 0.45;
  const availableHeight = Math.max(180, viewport.height - TOP_CLEARANCE - bottomClearance);

  const fitZoom = Math.min(availableWidth / bounds.width, availableHeight / bounds.height);
  const zoom = Math.min(AUTO_FOCUS_MAX_ZOOM, Math.max(MIN_READABLE_ZOOM, fitZoom));

  // 让节点垂直中心落在上部可视区中心（TOP_CLEARANCE + availableHeight / 2），为下方提示词框留白。
  const desiredScreenCenterY = TOP_CLEARANCE + availableHeight / 2;
  const shiftUpPx = Math.max(0, viewport.height / 2 - desiredScreenCenterY);

  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2 + shiftUpPx / zoom,
    zoom,
  };
}
