import { describe, expect, it, vi } from 'vitest';
import { acquireVideoUpscaleUpload } from './video-upscale-upload-limit';

describe('视频超分上传并发', () => {
  it('最多两次并发，释放一个额度后按等待顺序继续', async () => {
    const signal = new AbortController().signal;
    const first = await acquireVideoUpscaleUpload(signal);
    const second = await acquireVideoUpscaleUpload(signal);
    let thirdRelease: (() => void) | undefined;
    let fourthRelease: (() => void) | undefined;
    const thirdEntered = vi.fn();
    const fourthEntered = vi.fn();
    const third = acquireVideoUpscaleUpload(signal).then((release) => {
      thirdRelease = release;
      thirdEntered();
    });
    const fourth = acquireVideoUpscaleUpload(signal).then((release) => {
      fourthRelease = release;
      fourthEntered();
    });
    try {
      await Promise.resolve();
      expect(thirdEntered).not.toHaveBeenCalled();
      expect(fourthEntered).not.toHaveBeenCalled();
      first();
      await third;
      first();
      await Promise.resolve();
      expect(fourthEntered).not.toHaveBeenCalled();
      thirdRelease?.();
      await fourth;
      expect(fourthEntered).toHaveBeenCalledOnce();
    } finally {
      first();
      second();
      await third;
      thirdRelease?.();
      await fourth;
      fourthRelease?.();
    }
  });

  it('取消等待时移除其排队项，额度仍能供下一个任务使用', async () => {
    const signal = new AbortController().signal;
    const first = await acquireVideoUpscaleUpload(signal);
    const second = await acquireVideoUpscaleUpload(signal);
    const cancelled = new AbortController();
    const waiter = acquireVideoUpscaleUpload(cancelled.signal);
    const next = acquireVideoUpscaleUpload(signal);
    try {
      cancelled.abort();
      await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
      first();
      (await next)();
    } finally {
      first();
      second();
      (await next)();
    }
  });
});
