type CanvasViewport = { x: number; y: number; zoom: number };

const STORAGE_PREFIX = 'multimodal-canvas:viewport:';
// 画布手势缩放范围，含画布的 0.25 最小缩放以及 React Flow 的 2 倍最大缩放。
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;

/** 用户和项目 ID 成对编码，避免分隔符冲突。 */
export function canvasViewportMemoryKey(
  userId: string | null | undefined,
  projectId: string | null | undefined,
): string | undefined {
  return userId && projectId ? JSON.stringify([userId, projectId]) : undefined;
}

function validViewport(value: unknown): CanvasViewport | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { x, y, zoom } = value as Partial<CanvasViewport>;
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof zoom !== 'number' ||
    !Number.isFinite(zoom) ||
    zoom < MIN_ZOOM ||
    zoom > MAX_ZOOM
  ) {
    return undefined;
  }
  return { x, y, zoom };
}

export function readCanvasViewport(key: string): CanvasViewport | undefined {
  if (!key) return undefined;
  try {
    const value = window.localStorage.getItem(STORAGE_PREFIX + key);
    return value === null ? undefined : validViewport(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function writeCanvasViewport(key: string, viewport: CanvasViewport): void {
  if (!key) return;
  try {
    const value = validViewport(viewport);
    if (value) window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // 浏览器禁用存储或配额不足时保留当前视口，之后仍可尝试记录。
  }
}
