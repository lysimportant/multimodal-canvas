import { describe, expect, it, vi } from 'vitest';
import { createVideoUpscaleUpload } from './video-upscale-upload';

describe('视频超分上传并发', () => {
  it('首批上传尚未结束，后续上传独立开始，清理一个任务不会影响其他任务', async () => {
    const signal = new AbortController().signal;
    const errors = vi.fn();
    const uploads = Array.from({ length: 32 }, () => createVideoUpscaleUpload(signal, errors));
    try {
      const first = uploads[0]!;
      const close = vi.spyOn(first.temporaryFiles, 'close');
      for (const [index, upload] of uploads.entries())
        upload.files.set('video', new Blob([String(index)]));
      expect(new Set(uploads.map((upload) => upload.temporaryFiles)).size).toBe(32);
      await Promise.all([first.close(), first.close()]);
      expect(close).toHaveBeenCalledOnce();
      expect(first.files.size).toBe(0);
      for (const [index, upload] of uploads.slice(1).entries())
        expect(await upload.files.get('video')!.text()).toBe(String(index + 1));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await Promise.all(uploads.map((upload) => upload.close()));
    }
  });

  it('取消只中止本次上传，清理失败只报告一次', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const warn = vi.fn();
    expect(() => createVideoUpscaleUpload(cancelled.signal, warn)).toThrow(cancelled.signal.reason);
    const next = createVideoUpscaleUpload(new AbortController().signal, warn);
    vi.spyOn(next.temporaryFiles, 'close').mockRejectedValue(new Error('synthetic failure'));
    await Promise.all([next.close(), next.close()]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
