import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeUploadImagePreview } from './upload-image-preview-codec';
import {
  canPreviewUploadImage,
  getPreparedUploadImage,
  prepareUploadImage,
  releasePreparedUploadImage,
} from './upload-image-preview';

const reduced = new Blob(['synthetic preview'], { type: 'image/webp' });
const drawImage = vi.fn();
const sizes = vi.fn();

function imageFile(name = 'synthetic.png') {
  return new File(['synthetic bytes'], name, { type: 'image/png' });
}

function bitmap(width: number, height: number) {
  return { width, height, close: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(width: number, height: number) {
        sizes(width, height);
      }
      getContext() {
        return { drawImage };
      }
      async convertToBlob() {
        return reduced;
      }
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

describe('上传时的本机预览', () => {
  it('为压缩后很小的大图生成 640 像素缩图，并保留解码获得的原图尺寸', async () => {
    const fullSize = bitmap(4000, 3000);
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(fullSize));
    const result = await encodeUploadImagePreview(imageFile());

    expect(result).toEqual({ blob: reduced, originalWidth: 4000, originalHeight: 3000 });
    expect(sizes).toHaveBeenCalledExactlyOnceWith(640, 480);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(fullSize, 0, 0, 640, 480);
    expect(fullSize.close).toHaveBeenCalledOnce();
  });

  it('直接复用小图文件，旧浏览器的小文件仍可生成对象 URL', async () => {
    const small = bitmap(320, 240);
    const file = imageFile();
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(small));
    await expect(encodeUploadImagePreview(file)).resolves.toEqual({
      blob: file,
      originalWidth: 320,
      originalHeight: 240,
    });
    expect(drawImage).not.toHaveBeenCalled();
    expect(small.close).toHaveBeenCalledOnce();
    vi.stubGlobal('createImageBitmap', undefined);
    await expect(encodeUploadImagePreview(file)).resolves.toEqual({ blob: file });
    expect(
      canPreviewUploadImage(new File(['synthetic'], 'sample.svg', { type: 'image/svg+xml' })),
    ).toBe(false);
  });

  it('串行解码、移除已取消的排队任务，并按原文件及登录代次复用结果', async () => {
    const fullSize = bitmap(4000, 3000);
    let finishFirst!: (value: typeof fullSize) => void;
    const decode = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValue(fullSize);
    vi.stubGlobal('createImageBitmap', decode);
    const firstFile = imageFile('first.png');
    const removedFile = imageFile('removed.png');
    const nextFile = imageFile('next.png');
    const first = prepareUploadImage(firstFile, 2, new AbortController().signal);
    const canceled = new AbortController();
    const removed = prepareUploadImage(removedFile, 2, canceled.signal);
    const next = prepareUploadImage(nextFile, 2, new AbortController().signal);
    const rejection = expect(removed).rejects.toMatchObject({ name: 'AbortError' });
    canceled.abort();
    await rejection;
    expect(decode).toHaveBeenCalledExactlyOnceWith(firstFile);

    finishFirst(fullSize);
    const [firstImage, nextImage] = await Promise.all([first, next]);
    expect(decode.mock.calls).toEqual([[firstFile], [nextFile]]);
    expect(getPreparedUploadImage(firstFile, 2)).toBe(firstImage);
    expect(getPreparedUploadImage(firstFile, 3)).toBeUndefined();
    expect(getPreparedUploadImage(removedFile, 2)).toBeUndefined();
    expect(getPreparedUploadImage(nextFile, 2)).toBe(nextImage);
    releasePreparedUploadImage(firstFile, firstImage!);
    expect(getPreparedUploadImage(firstFile, 2)).toBeUndefined();
  });

  it('取消已开始的工作线程并允许下一张图继续', async () => {
    const workers: TestWorker[] = [];
    class TestWorker {
      postMessage = vi.fn();
      terminate = vi.fn();
      onmessage?: (event: { data: { blob: Blob } }) => void;
      constructor() {
        workers.push(this);
      }
    }
    vi.stubGlobal('Worker', TestWorker);
    const controller = new AbortController();
    const activeFile = imageFile('active.png');
    const nextFile = imageFile('next.png');
    const active = prepareUploadImage(activeFile, 1, controller.signal);
    const next = prepareUploadImage(nextFile, 1, new AbortController().signal);
    const rejection = expect(active).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(workers[0]?.postMessage).toHaveBeenCalledWith(activeFile));
    expect(workers).toHaveLength(1);

    controller.abort();
    await rejection;
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(workers[1]?.postMessage).toHaveBeenCalledWith(nextFile));
    workers[1].onmessage?.({ data: { blob: reduced } });
    await expect(next).resolves.toEqual({ blob: reduced });
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(getPreparedUploadImage(activeFile, 1)).toBeUndefined();
  });
});
