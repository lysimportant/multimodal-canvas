import { describe, expect, it, vi } from 'vitest';

import {
  assertUploadSize,
  buildUploadCompletePayload,
  buildUploadInitPayload,
  createCanvasUploadProgress,
  createCanvasUploadQueue,
  isApiOriginUrl,
  resolveCompleteUrl,
  resolveUploadUrl,
  sha256Hex,
  uploadFailureMessage,
  uploadTransferProgress,
  MAX_UPLOAD_SIZE_BYTES,
  UPLOAD_TIMEOUT_MS,
} from './upload-utils';

const metadata = {
  name: 'sample.png',
  mimeType: 'image/png',
  sizeBytes: 5,
  sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
};

describe('upload protocol helpers', () => {
  it('allows 30 minutes for a browser upload request', () => {
    expect(UPLOAD_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });

  it('accepts exactly 512 MB and rejects larger files before reading content', () => {
    expect(() =>
      assertUploadSize({ name: 'boundary.bin', size: MAX_UPLOAD_SIZE_BYTES }),
    ).not.toThrow();
    expect(() => assertUploadSize({ name: 'large.bin', size: MAX_UPLOAD_SIZE_BYTES + 1 })).toThrow(
      '512 MB',
    );
  });

  it('explains upload timeout, expired sessions and rejected sizes in Chinese', () => {
    expect(uploadFailureMessage('a.png', 410, 'upload_expired')).toContain('上传会话已过期');
    expect(uploadFailureMessage('a.png', 413)).toContain('512 MB');
    expect(uploadFailureMessage('a.png', 408)).toContain('上传超时');
    expect(uploadFailureMessage('a.png', 504)).toContain('上传超时');
    expect(uploadFailureMessage('a.png', 401)).toContain('重新登录');
    expect(uploadFailureMessage('a.png', 507)).toContain('服务器上传空间不足');
    expect(uploadFailureMessage('a.png', 500, '服务器繁忙')).toBe('服务器繁忙');
  });
  it('computes the lowercase SHA-256 digest used for upload deduplication', async () => {
    const bytes = new TextEncoder().encode('hello');
    expect(await sha256Hex(bytes)).toBe(metadata.sha256);
    expect(await sha256Hex(bytes.buffer)).toBe(metadata.sha256);
  });

  it('builds matching init and completion payloads from one metadata snapshot', () => {
    expect(buildUploadInitPayload(metadata)).toEqual(metadata);
    expect(buildUploadCompletePayload('upload-123', metadata)).toEqual({
      uploadId: 'upload-123',
      ...metadata,
    });
  });

  it('resolves API-relative upload URLs without altering presigned absolute URLs', () => {
    expect(resolveUploadUrl('/uploads/object', 'https://api.example.test')).toBe(
      'https://api.example.test/uploads/object',
    );
    expect(
      resolveUploadUrl(
        'https://storage.example.test/object?signature=x',
        'https://api.example.test',
      ),
    ).toBe('https://storage.example.test/object?signature=x');
    expect(resolveCompleteUrl('v1/assets/uploads/complete', 'https://api.example.test')).toBe(
      'https://api.example.test/v1/assets/uploads/complete',
    );
    expect(resolveCompleteUrl('/v1/assets/uploads/complete', 'https://api.example.test')).toBe(
      'https://api.example.test/v1/assets/uploads/complete',
    );
  });

  it('空 API 基址把当前站点当作同源 API，不把当前页面路径当成 API 根', () => {
    const page = 'http://127.0.0.1:8080/projects/demo';
    expect(isApiOriginUrl('/v1/assets/asset_1/content', '', page)).toBe(true);
    expect(isApiOriginUrl('/v1/assets/asset_1/versions/2/content', '', page)).toBe(true);
    expect(isApiOriginUrl('https://cdn.example/result.png', '', page)).toBe(false);
    expect(isApiOriginUrl('blob:http://127.0.0.1:8080/synthetic-thumbnail', '', page)).toBe(false);
    expect(isApiOriginUrl('data:image/png;base64,c3ludGhldGlj', '', page)).toBe(false);
    expect(
      isApiOriginUrl(
        'blob:http://localhost:3000/synthetic-thumbnail',
        'http://localhost:3000',
        page,
      ),
    ).toBe(false);
    expect(
      isApiOriginUrl(
        '/v1/assets/asset_1/content',
        'http://localhost:3000',
        'http://127.0.0.1:5173/projects/demo',
      ),
    ).toBe(false);
    expect(
      isApiOriginUrl(
        'http://localhost:3000/v1/assets/asset_1/content',
        'http://localhost:3000',
        'http://127.0.0.1:5173/projects/demo',
      ),
    ).toBe(true);
  });
});

describe('canvas upload progress', () => {
  it('weights transmission by file size and leaves failed files unconfirmed', () => {
    const progress = createCanvasUploadProgress([{ size: 2 }, { size: 8 }]);
    expect(progress.get()).toMatchObject({ phase: 'preparing', confirmed: 0, failed: 0 });
    progress.update(0, { phase: 'failed' });
    progress.update(1, { phase: 'transferring', fraction: 0.5 });
    expect(progress.get()).toEqual({
      phase: 'transferring',
      percent: 40,
      confirmed: 0,
      failed: 1,
      total: 2,
    });
    progress.update(1, { phase: 'confirming' });
    expect(progress.get()).toMatchObject({ phase: 'confirming', percent: null, confirmed: 0 });
    progress.update(1, { phase: 'confirmed' });
    expect(progress.get()).toMatchObject({ phase: 'settled', confirmed: 1, failed: 1 });
  });

  it('keeps unknown transfer lengths indeterminate', () => {
    const progress = createCanvasUploadProgress([{ size: 12 }]);
    progress.update(
      0,
      uploadTransferProgress({ lengthComputable: false, loaded: 3, total: 0 } as ProgressEvent),
    );
    expect(progress.get()).toMatchObject({ phase: 'transferring', percent: null });
  });
});

function pendingUpload() {
  let resolve!: (result: string) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<string>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { upload: vi.fn(() => result), resolve, reject };
}

describe('canvas upload queue', () => {
  it('starts at most two files and releases a slot when either file fails', async () => {
    const enqueue = createCanvasUploadQueue();
    const { signal } = new AbortController();
    const [first, second, third] = [pendingUpload(), pendingUpload(), pendingUpload()];
    const results = Promise.allSettled(
      [first, second, third].map(({ upload }, index) =>
        enqueue({ name: `${index}.png`, size: 1 }, signal, upload),
      ),
    );

    await vi.waitFor(() => expect(second.upload).toHaveBeenCalledOnce());
    expect(first.upload).toHaveBeenCalledOnce();
    expect(third.upload).not.toHaveBeenCalled();
    const failure = new Error('合成上传失败');
    second.reject(failure);
    await vi.waitFor(() => expect(third.upload).toHaveBeenCalledOnce());
    third.resolve('third');
    first.resolve('first');
    expect(await results).toEqual([
      { status: 'fulfilled', value: 'first' },
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: 'third' },
    ]);
  });

  it('uploads large files separately without rejecting them', async () => {
    const enqueue = createCanvasUploadQueue();
    const { signal } = new AbortController();
    const first = pendingUpload();
    const second = pendingUpload();
    const firstResult = enqueue(
      { name: 'first.mp4', size: MAX_UPLOAD_SIZE_BYTES },
      signal,
      first.upload,
    );
    const secondResult = enqueue({ name: 'second.mp4', size: 1 }, signal, second.upload);

    await vi.waitFor(() => expect(first.upload).toHaveBeenCalledOnce());
    expect(second.upload).not.toHaveBeenCalled();
    first.resolve('first');
    await expect(firstResult).resolves.toBe('first');
    await vi.waitFor(() => expect(second.upload).toHaveBeenCalledOnce());
    second.resolve('second');
    await expect(secondResult).resolves.toBe('second');
  });

  it('rejects queued files on cancellation while retaining active capacity until it is released', async () => {
    const enqueue = createCanvasUploadQueue();
    const project = new AbortController();
    const nextProject = new AbortController();
    const active = pendingUpload();
    const canceled = pendingUpload();
    const next = pendingUpload();
    const activeResult = enqueue(
      { name: 'active.mp4', size: MAX_UPLOAD_SIZE_BYTES },
      project.signal,
      active.upload,
    );
    const canceledResult = enqueue(
      { name: 'canceled.png', size: 1 },
      project.signal,
      canceled.upload,
    );
    const nextResult = enqueue({ name: 'next.png', size: 1 }, nextProject.signal, next.upload);

    await vi.waitFor(() => expect(active.upload).toHaveBeenCalledOnce());
    project.abort();
    await expect(canceledResult).rejects.toBe(project.signal.reason);
    expect(canceled.upload).not.toHaveBeenCalled();
    expect(next.upload).not.toHaveBeenCalled();
    active.resolve('active');
    await expect(activeResult).resolves.toBe('active');
    await vi.waitFor(() => expect(next.upload).toHaveBeenCalledOnce());
    next.resolve('next');
    await expect(nextResult).resolves.toBe('next');
  });
});
