import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareBackgroundImage } from './CanvasBackgroundImageStorage';

const png = new File(['synthetic'], 'test.png', { type: 'image/png' });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('处理本机背景图片', () => {
  it('按解码尺寸等比缩图，编码后释放解码对象', async () => {
    const bitmap = { width: 5120, height: 2880, close: vi.fn() };
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap),
    );
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const encoded = new Blob(['synthetic-background'], { type: 'image/webp' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(encoded),
    );

    await expect(prepareBackgroundImage(png)).resolves.toBe(encoded);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 2560, 1440);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('拦截空文件、过大的源文件和无法解码的图片', async () => {
    const decode = vi.fn().mockRejectedValue(new Error('synthetic decode failure'));
    vi.stubGlobal('createImageBitmap', decode);
    await expect(prepareBackgroundImage(new File([], 'empty.png'))).rejects.toThrow('有效的图片');
    const oversize = new File([png], 'large.png', { type: 'image/png' });
    Object.defineProperty(oversize, 'size', { value: 20 * 1024 * 1024 + 1 });
    await expect(prepareBackgroundImage(oversize)).rejects.toThrow('20 MB');
    expect(decode).not.toHaveBeenCalled();

    await expect(prepareBackgroundImage(png)).rejects.toThrow('无法读取这张图片');
    expect(decode).toHaveBeenCalledExactlyOnceWith(png);
  });
});
