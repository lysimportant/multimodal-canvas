export const UPLOAD_PREVIEW_MAX_SIDE = 640;
export const UPLOAD_PREVIEW_FAST_BYTES = 128 * 1024;

export type UploadImagePreview = {
  blob: Blob;
  originalWidth?: number;
  originalHeight?: number;
};

/** 浏览器解码后才信任尺寸。给节点的尺寸始终来自原图。 */
export async function encodeUploadImagePreview(
  file: File,
  signal?: AbortSignal,
): Promise<UploadImagePreview | null> {
  signal?.throwIfAborted();
  if (typeof createImageBitmap !== 'function') {
    // 旧浏览器可继续显示体积很小的本机文件；较大的等待服务端缩略图。
    return file.size <= UPLOAD_PREVIEW_FAST_BYTES ? { blob: file } : null;
  }

  const bitmap = await createImageBitmap(file);
  try {
    signal?.throwIfAborted();
    const { width: originalWidth, height: originalHeight } = bitmap;
    const largest = Math.max(originalWidth, originalHeight);
    if (!originalWidth || !originalHeight) return null;
    if (largest <= UPLOAD_PREVIEW_MAX_SIDE && file.size <= UPLOAD_PREVIEW_FAST_BYTES)
      return { blob: file, originalWidth, originalHeight };

    const scale = Math.min(1, UPLOAD_PREVIEW_MAX_SIDE / largest);
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));
    let blob: Blob | null;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(bitmap, 0, 0, width, height);
      blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
    } else {
      if (typeof document === 'undefined') return null;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      try {
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.drawImage(bitmap, 0, 0, width, height);
        blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    signal?.throwIfAborted();
    return blob?.size ? { blob, originalWidth, originalHeight } : null;
  } finally {
    bitmap.close();
  }
}
