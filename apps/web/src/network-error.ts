const fetchFailureMessages = new Set([
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed',
  'The Internet connection appears to be offline.',
  'The network connection was lost.',
]);

/** 仅识别浏览器的裸 fetch 传输错误，保留业务错误、状态码、取消与模块加载诊断。 */
export function isBrowserNetworkErrorMessage(message: string): boolean {
  return fetchFailureMessages.has(message.trim());
}

export function isBrowserNetworkError(error: unknown): boolean {
  return error instanceof TypeError && isBrowserNetworkErrorMessage(error.message);
}

/** 只用于无副作用的读取。尝试下一次前重新核对调用方生命周期。 */
export async function retryNetworkRead<T>(
  read: () => Promise<T>,
  delays: readonly number[],
  isCurrent: () => boolean,
): Promise<T> {
  for (const delay of delays) {
    try {
      return await read();
    } catch (error) {
      if (!isBrowserNetworkError(error) || !isCurrent()) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!isCurrent()) throw error;
    }
  }
  return read();
}
