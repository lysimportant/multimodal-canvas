import { describe, expect, it } from 'vitest';

import { CANVAS_NODE_STACK_OFFSET_X, CANVAS_NODE_STACK_OFFSET_Y } from '@multimodal-canvas/domain';
import {
  DEFAULT_NODE_FLOW_HEIGHT,
  DEFAULT_NODE_FLOW_WIDTH,
  NEW_NODE_BASE_Z_INDEX,
  NEW_NODE_PLACEMENT_GAP,
  NEW_NODE_VERTICAL_GAP,
  getCenteredCanvasNodePosition,
  getNextElevatedNodeZIndex,
  getToolbarCanvasNodePosition,
  getNodePlacementRightOf,
  placeUploadedCanvasNode,
} from './canvas-position';

const imageDimensions = { width: 400, height: 266 };

describe('canvas node positioning', () => {
  it('centers the default node in flow coordinates at the current viewport center', () => {
    const position = getCenteredCanvasNodePosition(
      { left: 64, top: 0, width: 1096, height: 900 },
      ({ x, y }) => ({ x: (x - 64) / 2, y: y / 2 }),
    );

    expect(position).toEqual({
      x: 1096 / 2 / 2 - DEFAULT_NODE_FLOW_WIDTH / 2,
      y: 900 / 2 / 2 - DEFAULT_NODE_FLOW_HEIGHT / 2,
    });
  });

  it('does not create a position for an unavailable viewport', () => {
    expect(
      getCenteredCanvasNodePosition({ left: 0, top: 0, width: 0, height: 400 }, ({ x, y }) => ({
        x,
        y,
      })),
    ).toBeUndefined();
  });
});

describe('new node placement', () => {
  const source = { position: { x: 100, y: 50 }, width: 400, height: 266 };
  const startX = 100 + 400 + NEW_NODE_PLACEMENT_GAP;
  const stepY = 266 + NEW_NODE_VERTICAL_GAP;

  it('places the new node directly opposite to the right of its source with a stable gap', () => {
    const position = getNodePlacementRightOf(source, [source], imageDimensions);

    expect(position).toEqual({
      x: source.position.x + source.width + 80,
      y: 50,
    });
  });

  it('keeps an explicitly requested horizontal gap', () => {
    expect(getNodePlacementRightOf(source, [source], imageDimensions, 32)).toEqual({
      x: source.position.x + source.width + 32,
      y: 50,
    });
  });

  it('skips slots where a nearby card would obscure the side handle', () => {
    const nearby = {
      ...imageDimensions,
      position: { x: startX + imageDimensions.width + 32, y: 50 },
    };
    expect(getNodePlacementRightOf(source, [source, nearby], imageDimensions)).toEqual({
      x: startX,
      y: 50 - stepY,
    });
  });

  it('fans out above then below like a mind map with vertical header clearance', () => {
    const first = { position: { x: startX, y: 50 }, width: 400, height: 266 };
    const secondPos = getNodePlacementRightOf(source, [source, first], imageDimensions);
    expect(secondPos).toEqual({
      x: startX,
      y: 50 - stepY,
    });

    const thirdPos = getNodePlacementRightOf(
      source,
      [source, first, { position: secondPos, ...imageDimensions }],
      imageDimensions,
    );
    expect(thirdPos).toEqual({
      x: startX,
      y: 50 + stepY,
    });
  });

  it('stacks with a slight offset near the source when nearby slots are all full', () => {
    const blockers = [0, -1, 1, -2, 2].map((offset) => ({
      position: { x: startX, y: 50 + offset * stepY },
      width: 400,
      height: 266,
    }));
    expect(getNodePlacementRightOf(source, [source, ...blockers], imageDimensions)).toEqual({
      x: startX + CANVAS_NODE_STACK_OFFSET_X,
      y: 50 + CANVAS_NODE_STACK_OFFSET_Y,
    });
  });

  it('treats missing sizes as defaults and respects vertical clearance', () => {
    const legacyNode = { position: { x: startX, y: 50 } };
    const position = getNodePlacementRightOf(source, [legacyNode], imageDimensions);
    expect(position).toEqual({
      x: startX,
      y: 50 - stepY,
    });
  });

  it('elevates new nodes above existing zIndex values', () => {
    expect(getNextElevatedNodeZIndex([])).toBe(NEW_NODE_BASE_Z_INDEX);
    expect(getNextElevatedNodeZIndex([{ zIndex: undefined }, { zIndex: 12 }])).toBe(13);
  });
});

describe('上传节点就近排布', () => {
  const textDimensions = { width: 320, height: 200 };
  const fallback = { x: 80, y: 80 };

  it('手机视口围绕已有图片依次放下文字和图片，使用占位卡的真实高度', () => {
    const zoom = 0.85;
    const viewport = { left: 0, top: 0, width: 390 / zoom, height: (844 - 64) / zoom };
    const source = {
      ...imageDimensions,
      position: {
        x: (viewport.width - imageDimensions.width) / 2,
        y: (viewport.height - imageDimensions.height) / 2,
      },
    };
    const options = { viewport, fallback, verticalFirst: true };
    const text = placeUploadedCanvasNode({
      ...options,
      dimensions: textDimensions,
      existing: [source],
    });
    const image = placeUploadedCanvasNode({
      ...options,
      dimensions: imageDimensions,
      existing: [source, { ...textDimensions, position: text }],
    });

    expect(text.y + textDimensions.height + NEW_NODE_VERTICAL_GAP).toBeCloseTo(source.position.y);
    expect(image.y).toBeCloseTo(source.position.y + source.height + NEW_NODE_VERTICAL_GAP);
    expect(text.y).toBeGreaterThanOrEqual(viewport.top);
    expect(image.y + imageDimensions.height).toBeLessThanOrEqual(viewport.height);
    expect(text.x).toBeGreaterThanOrEqual(viewport.left);
    expect(text.x + textDimensions.width).toBeLessThanOrEqual(viewport.width);
    expect(image.x).toBeGreaterThanOrEqual(viewport.left);
    expect(image.x + imageDimensions.width).toBeLessThanOrEqual(viewport.width);
  });

  it('桌面左右都有空位时先尝试已有图片右边缘', () => {
    const source = { ...imageDimensions, position: { x: 450, y: 245 } };
    const text = placeUploadedCanvasNode({
      dimensions: textDimensions,
      existing: [source],
      viewport: { left: 0, top: 0, width: 1300, height: 780 },
      fallback,
      verticalFirst: false,
    });
    expect(text.x).toBe(source.position.x + source.width + 80);
  });

  it('视口内没有空位时向外寻找仍留出 80px 的位置', () => {
    const source = { ...imageDimensions, position: { x: 0, y: 0 } };
    const position = placeUploadedCanvasNode({
      dimensions: imageDimensions,
      existing: [source],
      viewport: { left: 0, top: 0, ...imageDimensions },
      fallback,
      verticalFirst: false,
    });

    expect(position).toEqual({ x: source.width + 80, y: 0 });
  });
});

describe('胶囊新建节点定位', () => {
  it.each([0.5, 1, 2])('缩放 %s 时固定靠上，并水平居中', (zoom) => {
    const bounds = { left: 80, top: 64, width: 1200, height: 800 };
    const position = getToolbarCanvasNodePosition(
      bounds,
      ({ x, y }) => ({ x: (x - 80) / zoom, y: (y - 64) / zoom }),
      imageDimensions,
    )!;
    expect(position.x * zoom + (imageDimensions.width * zoom) / 2).toBe(600);
    expect(position.y * zoom).toBe(80);
    expect(position.y * zoom).toBeLessThan(bounds.height / 2);
  });
  it('小视口保留顶部空间，不对不可用画布生成坐标', () => {
    expect(
      getToolbarCanvasNodePosition({ left: 0, top: 0, width: 600, height: 200 }, (p) => p)?.y,
    ).toBe(50);
    expect(
      getToolbarCanvasNodePosition({ left: 0, top: 0, width: 0, height: 800 }, (p) => p),
    ).toBeUndefined();
  });
});
