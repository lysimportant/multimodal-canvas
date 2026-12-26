/** 超分的大文件并发只限制读取与创建任务，轮询不占用额度。 */
const MAX_CONCURRENT_UPLOADS = 2;
const waitingUploads = new Set<() => void>();
let activeUploads = 0;

/** 依到达顺序取得进程内上传额度，支持取消等待和重复释放。 */
export async function acquireVideoUpscaleUpload(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', abort);
        waitingUploads.delete(grant);
        resolve();
      };
      const abort = () => {
        waitingUploads.delete(grant);
        reject(signal.reason);
      };
      waitingUploads.add(grant);
      signal.addEventListener('abort', abort, { once: true });
    });
  } else {
    activeUploads += 1;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waitingUploads.values().next().value;
    if (next) next();
    else activeUploads -= 1;
  };
}
