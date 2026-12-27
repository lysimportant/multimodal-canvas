import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isBrowserNetworkError,
  isBrowserNetworkErrorMessage,
  retryNetworkRead,
} from './network-error';

afterEach(() => vi.useRealTimers());

describe('浏览器网络错误', () => {
  it.each(['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed'])(
    '精确识别裸错误 %s',
    (message) => {
      expect(isBrowserNetworkErrorMessage(message)).toBe(true);
      expect(isBrowserNetworkError(new TypeError(message))).toBe(true);
    },
  );

  it('保留业务、权限、脚本和取消错误', () => {
    expect(isBrowserNetworkError(new Error('Failed to fetch'))).toBe(false);
    expect(
      isBrowserNetworkError(new TypeError('Failed to fetch dynamically imported module: main.js')),
    ).toBe(false);
    expect(isBrowserNetworkError(new TypeError('权限不足'))).toBe(false);
    expect(isBrowserNetworkError(new DOMException('Failed to fetch', 'AbortError'))).toBe(false);
    expect(isBrowserNetworkError(new DOMException('Load failed', 'TimeoutError'))).toBe(false);
  });
});

describe('只读请求网络重试', () => {
  it('退避后恢复，成功后结束尝试', async () => {
    vi.useFakeTimers();
    const read = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue('ready');
    const result = retryNetworkRead(read, [250, 1_000], () => true);

    await vi.advanceTimersByTimeAsync(249);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('ready');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('持续失败按重试上限返回原错误', async () => {
    vi.useFakeTimers();
    const error = new TypeError('Load failed');
    const read = vi.fn().mockRejectedValue(error);
    const rejected = expect(retryNetworkRead(read, [250, 1_000], () => true)).rejects.toBe(error);

    await vi.advanceTimersByTimeAsync(1_250);
    await rejected;
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('等待期间项目切换时不会再次读取', async () => {
    vi.useFakeTimers();
    const error = new TypeError('Failed to fetch');
    const read = vi.fn().mockRejectedValue(error);
    let current = true;
    const rejected = expect(retryNetworkRead(read, [250, 1_000], () => current)).rejects.toBe(
      error,
    );

    await vi.advanceTimersByTimeAsync(50);
    current = false;
    await vi.advanceTimersByTimeAsync(200);
    await rejected;
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('业务错误不会触发重试', async () => {
    const error = new Error('权限不足');
    const read = vi.fn().mockRejectedValue(error);

    await expect(retryNetworkRead(read, [250, 1_000], () => true)).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
