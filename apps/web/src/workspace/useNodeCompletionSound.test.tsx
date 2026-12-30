import { cleanup, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNodeCompletionSound } from './useNodeCompletionSound';

function installAudioMock() {
  const context = {
    state: 'suspended' as AudioContextState,
    currentTime: 2,
    destination: {},
    resume: vi.fn(async () => {
      context.state = 'running';
    }),
    close: vi.fn(async () => {
      context.state = 'closed';
    }),
    createOscillator: vi.fn(() => ({
      type: 'triangle',
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    })),
    createGain: vi.fn(() => ({
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
  };
  const AudioContextMock = vi.fn(function AudioContextMock() {
    return context;
  });
  vi.stubGlobal('AudioContext', AudioContextMock);
  return { AudioContextMock, context };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useNodeCompletionSound', () => {
  it('在空闲时预建上下文并把播放解锁留给真实交互', () => {
    const { AudioContextMock, context } = installAudioMock();
    let prewarm: (() => void) | undefined;
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn((callback: IdleRequestCallback) => {
        prewarm = () => callback({ didTimeout: false, timeRemaining: () => 20 });
        return 17;
      }),
    );
    vi.stubGlobal('cancelIdleCallback', cancelIdleCallback);
    const { result, unmount } = renderHook(useNodeCompletionSound);

    expect(AudioContextMock).not.toHaveBeenCalled();
    expect(prewarm).toBeDefined();
    prewarm!();
    expect(AudioContextMock).toHaveBeenCalledTimes(1);
    expect(context.resume).not.toHaveBeenCalled();

    fireEvent.pointerUp(window);
    result.current('idle-prewarmed');
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.createOscillator).toHaveBeenCalledTimes(1);
    unmount();
    expect(cancelIdleCallback).not.toHaveBeenCalled();
  });

  it('用户交互后复用上下文，每个成功运行只播放一个短音', () => {
    const { AudioContextMock, context } = installAudioMock();
    const { result, rerender } = renderHook(useNodeCompletionSound);
    const notify = result.current;

    notify('before-gesture');
    expect(AudioContextMock).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    notify('before-gesture');
    notify('run-a');
    notify('run-a');
    rerender();
    expect(result.current).toBe(notify);

    fireEvent.keyDown(window, { key: 'Enter' });
    result.current('run-b');
    expect(AudioContextMock).toHaveBeenCalledTimes(1);
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.createOscillator).toHaveBeenCalledTimes(2);
    const firstTone = context.createOscillator.mock.results[0]!.value;
    const firstVolume = context.createGain.mock.results[0]!.value;
    expect(firstTone.type).toBe('sine');
    expect(firstTone.start).toHaveBeenCalledExactlyOnceWith(context.currentTime);
    expect(firstTone.stop).toHaveBeenCalledExactlyOnceWith(context.currentTime + 0.18);
    firstTone.onended?.();
    expect(firstTone.disconnect).toHaveBeenCalledTimes(1);
    expect(firstVolume.disconnect).toHaveBeenCalledTimes(1);
  });

  it('浏览器拒绝解锁时静默，下一次交互恢复后只提示新运行', () => {
    const { context } = installAudioMock();
    context.resume.mockRejectedValueOnce(new Error('音频播放受限'));
    const { result } = renderHook(useNodeCompletionSound);

    fireEvent.keyDown(window, { key: 'Enter' });
    result.current('blocked');
    expect(context.createOscillator).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    result.current('blocked');
    result.current('allowed');
    expect(context.createOscillator).toHaveBeenCalledTimes(1);
  });

  it('卸载时关闭上下文并停止响应后续交互与运行', () => {
    const { AudioContextMock, context } = installAudioMock();
    const { result, unmount } = renderHook(useNodeCompletionSound);
    fireEvent.pointerUp(window);

    const notify = result.current;
    unmount();
    fireEvent.pointerUp(window);
    fireEvent.keyDown(window, { key: 'Enter' });
    notify('after-unmount');

    expect(context.close).toHaveBeenCalledTimes(1);
    expect(AudioContextMock).toHaveBeenCalledTimes(1);
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.createOscillator).not.toHaveBeenCalled();
  });

  it('浏览器缺少 Web Audio 时仍返回可调用的通知函数', () => {
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);
    const { result } = renderHook(useNodeCompletionSound);
    fireEvent.pointerUp(window);
    expect(() => result.current('unsupported')).not.toThrow();
  });
});
