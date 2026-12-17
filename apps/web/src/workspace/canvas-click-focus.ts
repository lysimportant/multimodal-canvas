type Size = { width: number; height: number };
type NodeBounds = Size & { x: number; y: number };

export const CLICK_FOCUS_ZOOM_THRESHOLD = 0.3;
export const CANVAS_MAX_ZOOM = 2;
const READABLE_ZOOM = 1;
const PREFERRED_ZOOM = 1.2;
const TOP_CLEARANCE = 88;
const BOTTOM_EDITOR_MAX_HEIGHT = 430;

/**
 * 聚焦节点时将节点置于视口中上部，下方留出提示词输入框空间避免堆叠，
 * 同时左右保留余量以便看到相邻节点。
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

  const zoom = Math.max(
    READABLE_ZOOM,
    Math.min(PREFERRED_ZOOM, availableWidth / bounds.width, availableHeight / bounds.height),
  );

  // 让节点垂直中心落在上部可视区中心（TOP_CLEARANCE + availableHeight / 2），为下方提示词框留白。
  const desiredScreenCenterY = TOP_CLEARANCE + availableHeight / 2;
  const shiftUpPx = Math.max(0, viewport.height / 2 - desiredScreenCenterY);

  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2 + shiftUpPx / zoom,
    zoom,
  };
}
