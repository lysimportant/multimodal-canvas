import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkUploadSpool, MAX_UPLOAD_BYTES, withUploadBody } from './upload-spool';

const mib = 1024 * 1024;
async function fixture(sizeBytes = 3 * mib) {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-upload-spool-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  return { directory, controller, signal: controller.signal, sizeBytes, cleanupFailed: vi.fn() };
}
describe('upload spool', () => {
  it('checks explicit configuration before serving traffic and removes the probe', async () => {
    const { directory } = await fixture();
    expect(await checkUploadSpool(undefined)).toBeUndefined();
    await expect(checkUploadSpool('')).rejects.toThrow('absolute');
    await expect(checkUploadSpool('relative')).rejects.toThrow('absolute');
    await expect(checkUploadSpool(join(directory, 'missing'))).rejects.toThrow('writable');
    expect(await checkUploadSpool(directory)).toBe(directory);
    expect(await readdir(directory)).toEqual([]);
  });

  it('keeps exactly 2 MiB in memory and preserves the original buffered fallback', async () => {
    for (const size of [2 * mib, 3 * mib]) {
      const options = await fixture(size);
      const content = Buffer.alloc(size, 8);
      await withUploadBody(
        Readable.from([content]),
        { ...options, directory: size === 2 * mib ? options.directory : undefined },
        async (body) => {
          if (body.kind !== 'buffer') throw new Error('expected buffer');
          expect(body.content).toBe(content);
          expect(body.sha256).toBe(createHash('sha256').update(content).digest('hex'));
        },
      );
      expect(await readdir(options.directory)).toEqual([]);
    }
  });

  it('enforces the actual size limit without buffering an oversized chunked object', async () => {
    const options = await fixture(1);
    const block = Buffer.alloc(mib);
    function* parts() {
      for (let i = 0; i < MAX_UPLOAD_BYTES / mib; i++) yield block;
      yield block.subarray(0, 1);
      throw new Error('must stop reading at the limit');
    }
    const result = await withUploadBody(Readable.from(parts()), options, async (body) => body);
    expect(result).toEqual({ kind: 'tooLarge' });
    expect(await readdir(options.directory)).toEqual([]);
  });

  it('distinguishes a size mismatch from a transport length mismatch and cleans up both', async () => {
    const options = await fixture();
    const short = () => Readable.from([Buffer.alloc(128)]);
    expect(await withUploadBody(short(), options, async (body) => body.kind)).toBe('wrongSize');
    await expect(
      withUploadBody(short(), { ...options, contentLength: 256 }, async (body) => body),
    ).rejects.toMatchObject({ code: 'FST_ERR_CTP_INVALID_CONTENT_LENGTH' });
    expect(await readdir(options.directory)).toEqual([]);
  });

  it('aborts a stalled remote read and never calls the consumer', async () => {
    const options = await fixture();
    const stream = new PassThrough();
    const consume = vi.fn(async () => {});
    const pending = withUploadBody(stream, options, consume);
    stream.write(Buffer.alloc(512));
    await vi.waitFor(async () => expect(await readdir(options.directory)).toHaveLength(1));
    options.controller.abort();
    await expect(pending).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
    expect(consume).not.toHaveBeenCalled();
    expect(await readdir(options.directory)).toEqual([]);
  });

  it('keeps concurrent requests isolated when a consumer throws', async () => {
    const options = await fixture();
    const block = Buffer.alloc(options.sizeBytes, 4);
    const source = () => Readable.from([block]);
    await expect(
      withUploadBody(source(), options, async (first) => {
        if (first.kind !== 'file') throw new Error('expected file');
        await withUploadBody(source(), options, async (second) => {
          if (second.kind !== 'file') throw new Error('expected file');
          expect(second.path).not.toBe(first.path);
          expect(second.contentMD5).toBe(createHash('md5').update(block).digest('base64'));
          expect((await stat(second.path)).size).toBe(block.length);
        });
        expect((await stat(first.path)).size).toBe(block.length);
        throw new Error('storage unavailable');
      }),
    ).rejects.toThrow('storage unavailable');
    expect(options.cleanupFailed).not.toHaveBeenCalled();
    expect(await readdir(options.directory)).toEqual([]);
  });
});
