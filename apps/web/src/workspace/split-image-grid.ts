import type { Asset } from '@multimodal-canvas/domain';
import { fetchNodeAssetDownload } from './node-asset-download';

/** 按左上、右上、左下、右下顺序裁切当前版本原图，全部编码成功后才返回。 */
export async function splitImageGrid(asset: Asset, signal?: AbortSignal): Promise<File[]> {
  signal?.throwIfAborted();
  if (asset.mediaType !== 'image') throw new Error('只能切分图片');

  const { blob, filename } = await withAbort(fetchNodeAssetDownload(asset, signal), signal);
  signal?.throwIfAborted();
  const canvas = document.createElement('canvas');
  const bitmap = await withAbort(createImageBitmap(blob), signal, (decoded) => decoded.close());
  try {
    signal?.throwIfAborted();
    if (bitmap.width < 2 || bitmap.height < 2) throw new Error('图片宽高至少需要 2 像素');

    const left = Math.floor(bitmap.width / 2);
    const top = Math.floor(bitmap.height / 2);
    const right = bitmap.width - left;
    const bottom = bitmap.height - top;
    const regions = [
      [0, 0, left, top],
      [left, 0, right, top],
      [0, top, left, bottom],
      [left, top, right, bottom],
    ] as const;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('浏览器无法创建图片画布');

    const basename = filename.replace(/\.[^.]+$/, '') || '图片';
    const files: File[] = [];
    for (const [index, [x, y, width, height]] of regions.entries()) {
      signal?.throwIfAborted();
      canvas.width = width;
      canvas.height = height;
      context.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
      const png = await withAbort(
        new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((result) => {
            if (result?.size) resolve(result);
            else reject(new Error('图片分格 PNG 编码失败'));
          }, 'image/png');
        }),
        signal,
      );
      signal?.throwIfAborted();
      files.push(new File([png], `${basename}-${index + 1}.png`, { type: 'image/png' }));
    }
    return files;
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** 浏览器的解码和 PNG 编码无法中断，取消后丢弃迟到结果。 */
function withAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
  discard?: (value: T) => void,
): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) discard?.(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
