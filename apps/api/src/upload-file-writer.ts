import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { addAbortListener, once } from 'node:events';
import { createReadStream } from 'node:fs';

export async function putUploadFile(
  client: S3Client,
  bucket: string,
  key: string,
  filePath: string,
  sizeBytes: number,
  contentType?: string,
  signal?: AbortSignal,
  contentMD5?: string,
): Promise<void> {
  signal?.throwIfAborted();

  const file = createReadStream(filePath);
  const closed = new Promise<void>((resolve) => file.once('close', resolve));
  const readFailure = new AbortController();
  const abortSignal = signal ? AbortSignal.any([signal, readFailure.signal]) : readFailure.signal;
  // SDK pipe() 不会把源流的错误转发给 HTTP 请求。
  file.on('error', (error) => readFailure.abort(error));

  let abortListener: Disposable | undefined;
  try {
    await once(file, 'open', { signal: abortSignal });
    abortSignal.throwIfAborted();
    const upload = client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: file,
        ContentLength: sizeBytes,
        ...(contentMD5 ? { ContentMD5: contentMD5 } : {}),
        ...(contentType !== undefined ? { ContentType: contentType } : {}),
      }),
      { abortSignal },
    );
    const stopped = new Promise<never>((_resolve, reject) => {
      abortListener = addAbortListener(abortSignal, () => reject(abortSignal.reason));
    });
    await Promise.race([stopped, upload]);
  } catch (error) {
    abortSignal.throwIfAborted();
    throw error;
  } finally {
    abortListener?.[Symbol.dispose]();
    file.destroy();
    await closed;
  }
  readFailure.signal.throwIfAborted();
}
