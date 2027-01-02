import type { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { ReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { putUploadFile } from './upload-file-writer';

const bucket = 'test-bucket';
const key = 'uploads/test-object';
const content = Buffer.alloc(256 * 1024, 42);

function mockClient(
  send: (command: PutObjectCommand, options: { abortSignal: AbortSignal }) => Promise<unknown>,
) {
  const mock = vi.fn(send);
  return { client: { send: mock } as unknown as S3Client, send: mock };
}

describe('putUploadFile', () => {
  let directory: string;
  let filePath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'canvas-upload-file-writer-'));
    filePath = join(directory, 'upload.bin');
    await writeFile(filePath, content);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('puts the file as a stream with explicit length and content type', async () => {
    const chunks: Buffer[] = [];
    const { client, send } = mockClient(async ({ input }) => {
      expect(input.Body).toBeInstanceOf(ReadStream);
      for await (const chunk of input.Body as ReadStream) chunks.push(chunk);
    });

    const md5 = createHash('md5').update(content).digest('base64');
    await putUploadFile(
      client,
      bucket,
      key,
      filePath,
      content.length,
      'application/octet-stream',
      undefined,
      md5,
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [{ input }, { abortSignal }] = send.mock.calls[0];
    expect(input).toMatchObject({
      Bucket: bucket,
      Key: key,
      ContentLength: content.length,
      ContentMD5: md5,
      ContentType: 'application/octet-stream',
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).equals(content)).toBe(true);
    expect((input.Body as ReadStream).closed).toBe(true);
    expect(getEventListeners(abortSignal, 'abort')).toHaveLength(0);
  });

  it('closes the file after storage rejects the request and leaves unknown content type unset', async () => {
    const failure = new Error('storage rejected the upload');
    const { client, send } = mockClient(async ({ input }) => {
      const file = input.Body as ReadStream;
      await once(file, 'data');
      file.pause();
      throw failure;
    });

    await expect(putUploadFile(client, bucket, key, filePath, content.length)).rejects.toBe(
      failure,
    );

    expect(send).toHaveBeenCalledTimes(1);
    const { input } = send.mock.calls[0][0];
    expect(input).not.toHaveProperty('ContentType');
    expect((input.Body as ReadStream).closed).toBe(true);
    expect((input.Body as ReadStream).bytesRead).toBeLessThan(content.length);
  });

  it('reports an open error before invoking storage', async () => {
    const { client, send } = mockClient(async () => {});

    await expect(
      putUploadFile(client, bucket, key, join(directory, 'missing.bin'), content.length),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(send).not.toHaveBeenCalled();
  });

  it('aborts the storage request and closes the file on a read error', async () => {
    const failure = new Error('file read failed');
    const { client, send } = mockClient(async ({ input }) => {
      const file = input.Body as ReadStream;
      await once(file, 'data');
      file.destroy(failure);
      return new Promise(() => {});
    });

    await expect(putUploadFile(client, bucket, key, filePath, content.length)).rejects.toBe(
      failure,
    );

    const [{ input }, { abortSignal }] = send.mock.calls[0];
    expect(abortSignal.reason).toBe(failure);
    expect((input.Body as ReadStream).closed).toBe(true);
  });

  it('stops reading and closes the file when the caller aborts an active request', async () => {
    const controller = new AbortController();
    const failure = new Error('upload canceled');
    const { client, send } = mockClient(async ({ input }) => {
      const file = input.Body as ReadStream;
      await once(file, 'data');
      file.pause();
      controller.abort(failure);
      return new Promise(() => {});
    });

    await expect(
      putUploadFile(client, bucket, key, filePath, content.length, undefined, controller.signal),
    ).rejects.toBe(failure);

    const [{ input }, { abortSignal }] = send.mock.calls[0];
    expect(abortSignal.reason).toBe(failure);
    expect((input.Body as ReadStream).closed).toBe(true);
    expect((input.Body as ReadStream).bytesRead).toBeLessThan(content.length);
  });

  it('rejects an already-aborted signal before opening the file or invoking storage', async () => {
    const failure = new Error('upload canceled');
    const { client, send } = mockClient(async () => {});

    await expect(
      putUploadFile(
        client,
        bucket,
        key,
        join(directory, 'missing.bin'),
        content.length,
        undefined,
        AbortSignal.abort(failure),
      ),
    ).rejects.toBe(failure);
    expect(send).not.toHaveBeenCalled();
  });
});
