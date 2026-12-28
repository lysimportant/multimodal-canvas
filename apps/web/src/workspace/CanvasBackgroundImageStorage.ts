const DATABASE = 'multimodal-canvas-backgrounds';
const STORE = 'images';
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_BACKGROUND_SIDE = 2560;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('本机背景存储暂不可用'));
    };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      transaction.onabort = () => reject(transaction.error ?? new Error('本机背景存储操作已中止'));
      const request = operation(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

export async function readBackgroundImage(userId: string): Promise<Blob | null> {
  const image: unknown = await transact('readonly', (store) => store.get(userId));
  if (image === undefined) return null;
  if (!(image instanceof Blob) || !image.size || !image.type.startsWith('image/')) {
    throw new Error('保存的背景图片无效');
  }
  return image;
}

export async function writeBackgroundImage(userId: string, image: Blob | null): Promise<void> {
  if (image) await transact('readwrite', (store) => store.put(image, userId));
  else await transact('readwrite', (store) => store.delete(userId));
}

/** 以浏览器解码结果为准，将本地文件转成大小受限的静态位图。 */
export async function prepareBackgroundImage(file: File): Promise<Blob> {
  if (!file.size || (file.type && !file.type.startsWith('image/'))) {
    throw new Error('请选择有效的图片文件');
  }
  if (file.size > MAX_FILE_BYTES) throw new Error('背景图片不能超过 20 MB');
  if (typeof createImageBitmap !== 'function') throw new Error('当前浏览器无法解码背景图片');

  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取这张图片，请选择其他图片');
  });
  const canvas = document.createElement('canvas');
  try {
    if (!bitmap.width || !bitmap.height) throw new Error('图片尺寸无效');
    const scale = Math.min(1, MAX_BACKGROUND_SIDE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前浏览器无法处理背景图片');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (image) => {
          if (image?.size) resolve(image);
          else reject(new Error('无法处理这张图片，请选择其他图片'));
        },
        'image/webp',
        0.86,
      );
    });
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
