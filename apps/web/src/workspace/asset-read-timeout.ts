/** 覆盖请求和正文读取。即使底层读取没有及时响应取消，调用方也能释放共享资源。 */
export async function withAssetReadTimeout<T>(
  controller: AbortController,
  timeoutMs: number,
  message: string,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { signal } = controller;
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  const timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
  try {
    return await Promise.race([aborted, read(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
