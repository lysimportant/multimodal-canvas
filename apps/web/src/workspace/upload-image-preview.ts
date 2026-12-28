import { MAX_UPLOAD_SIZE_BYTES } from '../upload-utils';
import { encodeUploadImagePreview, type UploadImagePreview } from './upload-image-preview-codec';

export function canPreviewUploadImage(file: File): boolean {
  return (
    file.size > 0 &&
    file.size <= MAX_UPLOAD_SIZE_BYTES &&
    /^image\/(png|jpe?g|webp|gif|avif|bmp)$/i.test(file.type)
  );
}

// 结果只跟随当前文件对象。上传进程释放 File 后，此处不会保留原文件或缩图。
const prepared = new WeakMap<File, { generation: number; image: UploadImagePreview }>();
const waiting: Array<() => void> = [];
let decoding = false;

export function getPreparedUploadImage(file: File, generation: number) {
  const entry = prepared.get(file);
  return entry?.generation === generation ? entry.image : undefined;
}

export function releasePreparedUploadImage(file: File, image: UploadImagePreview) {
  if (prepared.get(file)?.image === image) prepared.delete(file);
}

function reserveDecode(signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => {
      const index = waiting.indexOf(start);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      decoding = true;
      resolve(() => {
        decoding = false;
        waiting.shift()?.();
      });
    };
    if (decoding) {
      waiting.push(start);
      signal.addEventListener('abort', cancel, { once: true });
    } else {
      start();
    }
  });
}

function encodeInWorker(file: File, signal: AbortSignal): Promise<UploadImagePreview | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./upload-image-preview.worker.ts', import.meta.url), {
      type: 'module',
    });
    const close = () => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => {
      close();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<UploadImagePreview | null>) => {
      close();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      close();
      reject(new Error('预览线程不可用'));
    };
    worker.onmessageerror = () => {
      close();
      reject(new Error('无法读取本机预览'));
    };
    try {
      worker.postMessage(file);
    } catch (error) {
      close();
      reject(error);
    }
  });
}

/** 同一时刻只处理一个可见预览。上传队列独立，始终接收原 File。 */
export async function prepareUploadImage(
  file: File,
  generation: number,
  signal: AbortSignal,
): Promise<UploadImagePreview | null> {
  if (!canPreviewUploadImage(file)) return null;
  const release = await reserveDecode(signal);
  try {
    signal.throwIfAborted();
    const existing = getPreparedUploadImage(file, generation);
    if (existing) return existing;
    const image =
      typeof Worker === 'function' && typeof OffscreenCanvas !== 'undefined'
        ? await encodeInWorker(file, signal).catch(() => encodeUploadImagePreview(file, signal))
        : await encodeUploadImagePreview(file, signal);
    signal.throwIfAborted();
    if (image) prepared.set(file, { generation, image });
    return image;
  } finally {
    release();
  }
}
