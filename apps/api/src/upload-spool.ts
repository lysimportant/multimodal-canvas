import { createHash, randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setImmediate as yieldToRequests } from 'node:timers/promises';

const MEMORY_THRESHOLD = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export type UploadBody =
  | { kind: 'file'; path: string; sizeBytes: number; sha256: string; contentMD5: string }
  | { kind: 'buffer'; content: Buffer; sizeBytes: number; sha256: string }
  | { kind: 'tooLarge' }
  | { kind: 'wrongSize' };

/** 只探测显式配置的目录。缺失或只读时不回落到内存盘。 */
export async function checkUploadSpool(path: string | undefined) {
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error('API_UPLOAD_SPOOL_DIR must be an absolute directory');
  const probe = join(path, 'probe-' + randomUUID());
  try {
    const handle = await open(probe, 'wx', 0o600);
    try {
      await handle.writeFile('ok');
    } finally {
      await handle.close();
      await unlink(probe);
    }
  } catch {
    throw new Error('API_UPLOAD_SPOOL_DIR must be a writable directory');
  }
  return path;
}

/** 返回前关闭文件，消费结束再释放。HTTP 流早退时由路由刷出错误后关闭连接。 */
export async function withUploadBody<T>(
  source: Readable,
  options: {
    directory?: string;
    sizeBytes: number;
    signal: AbortSignal;
    http?: boolean;
    contentLength?: number;
    cleanupFailed: () => void;
  },
  consume: (body: UploadBody) => Promise<T>,
): Promise<T> {
  const { signal, sizeBytes, directory } = options;
  let file: FileHandle | undefined;
  let path: string | undefined;
  const chunks: Buffer[] = [];
  const hash = createHash('sha256');
  let total = 0;
  let sinceYield = 0;
  // 等待文件打开时也可能发生上游断流，先接住错误，迭代器会传播对应的异常。
  const onError = () => {};
  const cancel = () => {
    if (!options.http) source.destroy();
  };
  source.on('error', onError);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (directory && sizeBytes > MEMORY_THRESHOLD) {
      const name = join(directory, 'upload-' + randomUUID() + '.tmp');
      file = await open(name, 'wx', 0o600);
      path = name;
    }
    let tooLarge = false;
    // 文件上传使用普通定长 PUT，在同一遍读取时计算对象存储可验证的传输校验值。
    const md5 = file ? createHash('md5') : undefined;
    try {
      signal.throwIfAborted();
      for await (const chunk of source.iterator({ destroyOnReturn: false })) {
        signal.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.byteLength;
        if (total > MAX_UPLOAD_BYTES) {
          tooLarge = true;
          break;
        }
        // 会话小而实际对象大时，仍按实收长度检查 413，绝不把超出的内容积在内存。
        if (total > sizeBytes) continue;
        if (!file) chunks.push(bytes);
        for (let offset = 0; offset < bytes.length; offset += MEMORY_THRESHOLD) {
          const part = bytes.subarray(offset, offset + MEMORY_THRESHOLD);
          if (sinceYield >= MEMORY_THRESHOLD) {
            await yieldToRequests();
            signal.throwIfAborted();
            sinceYield = 0;
          }
          hash.update(part);
          md5?.update(part);
          sinceYield += part.length;
          if (file) await file.writeFile(part);
        }
      }
    } finally {
      await file?.close();
      if (!options.http) source.destroy();
    }
    signal.throwIfAborted();
    if (tooLarge) return await consume({ kind: 'tooLarge' });
    if (options.contentLength !== undefined && total !== options.contentLength) {
      throw Object.assign(new Error('invalid content length'), {
        code: 'FST_ERR_CTP_INVALID_CONTENT_LENGTH',
      });
    }
    if (total !== sizeBytes) return await consume({ kind: 'wrongSize' });
    const sha256 = hash.digest('hex');
    return await consume(
      path && md5
        ? { kind: 'file', path, sizeBytes, sha256, contentMD5: md5.digest('base64') }
        : {
            kind: 'buffer',
            content: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total),
            sizeBytes,
            sha256,
          },
    );
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!options.http && !source.destroyed) source.destroy();
    source.off('error', onError);
    if (path) await unlink(path).catch(options.cleanupFailed);
  }
}
