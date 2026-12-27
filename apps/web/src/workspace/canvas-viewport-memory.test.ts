import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canvasViewportMemoryKey,
  readCanvasViewport,
  writeCanvasViewport,
} from './canvas-viewport-memory';

const viewport = { x: -310.5, y: 105, zoom: 0.75 };
const prefix = 'multimodal-canvas:viewport:';
const key = canvasViewportMemoryKey('user-a', 'project-a')!;

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('canvas viewport memory', () => {
  it('只为明确的账号和项目创建 key，分隔符不会造成冲突', () => {
    expect(canvasViewportMemoryKey(undefined, 'project-a')).toBeUndefined();
    expect(canvasViewportMemoryKey('user-a', null)).toBeUndefined();
    expect(canvasViewportMemoryKey('', '')).toBeUndefined();
    expect(canvasViewportMemoryKey('a:b', 'c')).not.toBe(canvasViewportMemoryKey('a', 'b:c'));
  });

  it('按用户和项目隔离且不会覆盖其他存储项', () => {
    const otherProject = canvasViewportMemoryKey('user-a', 'project-b')!;
    const otherUser = canvasViewportMemoryKey('user-b', 'project-a')!;
    window.localStorage.setItem(key, 'other-feature');
    expect(readCanvasViewport(key)).toBeUndefined();
    writeCanvasViewport(key, viewport);
    expect(readCanvasViewport(otherUser)).toBeUndefined();
    expect(readCanvasViewport(otherProject)).toBeUndefined();
    writeCanvasViewport(otherProject, { x: 0, y: 10, zoom: 2 });
    writeCanvasViewport(otherUser, { x: 10, y: 0, zoom: 0.25 });
    expect(readCanvasViewport(key)).toEqual(viewport);
    expect(readCanvasViewport(otherProject)).toEqual({ x: 0, y: 10, zoom: 2 });
    expect(readCanvasViewport(otherUser)).toEqual({ x: 10, y: 0, zoom: 0.25 });
    expect(window.localStorage.getItem(key)).toBe('other-feature');
  });

  it('保存并恢复 200% 以上的有限缩放', () => {
    const enlargedViewport = { x: -600, y: 150, zoom: 3.25 };
    writeCanvasViewport(key, enlargedViewport);
    expect(readCanvasViewport(key)).toEqual(enlargedViewport);
  });

  it.each([
    '{',
    'null',
    '[]',
    '{}',
    '{"x":0,"y":1,"zoom":"1"}',
    '{"x":1e999,"y":0,"zoom":1}',
    '{"x":0,"y":0,"zoom":0}',
    '{"x":0,"y":0,"zoom":0.2}',
    '{"x":0,"y":0,"zoom":1e999}',
  ])('忽略损坏或不合法的存储值 %s', (value) => {
    window.localStorage.setItem(prefix + key, value);
    expect(readCanvasViewport(key)).toBeUndefined();
  });

  it('忽略非法写入，并保留最后一次有效值', () => {
    writeCanvasViewport(key, viewport);
    writeCanvasViewport(key, { ...viewport, x: NaN });
    writeCanvasViewport(key, { ...viewport, y: Infinity });
    writeCanvasViewport(key, { ...viewport, zoom: -1 });
    writeCanvasViewport(key, { ...viewport, zoom: Infinity });
    writeCanvasViewport('', viewport);
    expect(readCanvasViewport(key)).toEqual(viewport);
    expect(window.localStorage.getItem(prefix)).toBeNull();
  });

  it('存储被禁用时安全返回', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Unavailable', 'SecurityError');
    });
    expect(readCanvasViewport(key)).toBeUndefined();
    expect(() => writeCanvasViewport(key, viewport)).not.toThrow();
  });

  it('达到存储配额时保留上次记录', () => {
    writeCanvasViewport(key, viewport);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota reached', 'QuotaExceededError');
    });
    expect(() => writeCanvasViewport(key, { ...viewport, x: 20 })).not.toThrow();
    expect(readCanvasViewport(key)).toEqual(viewport);
  });
});
