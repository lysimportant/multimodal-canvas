import { expect, it } from 'vitest';
import { CANVAS_MAX_ZOOM, getCanvasClickFocus } from './canvas-click-focus';

it('手动缩放无最大值，自动聚焦仍限制在 90%', () => {
  const focus = getCanvasClickFocus(
    { x: 10, y: 20, width: 100, height: 100 },
    { width: 1600, height: 1000 },
  );

  expect(CANVAS_MAX_ZOOM).toBe(Number.POSITIVE_INFINITY);
  expect(focus?.zoom).toBe(0.9);
});
