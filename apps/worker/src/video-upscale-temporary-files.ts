import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

class FrozenVideoLengthError extends Error {}

/** 单次提交专用。目录与文件名由本进程生成，关闭时只移除此处登记的文件。 */
export class VideoUpscaleTemporaryFiles {
  private directory?: string;
  private readonly paths = new Set<string>();
  private nextFile = 0;
  private closing?: Promise<void>;

  constructor(private readonly parentDirectory = tmpdir()) {}

  async write(
    source: Readable,
    expectedSize: number,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (this.closing || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
      source.destroy();
      throw new Error('invalid video temporary file request');
    }
    let path: string | undefined;
    try {
      signal?.throwIfAborted();
      if (!this.directory) {
        this.directory = await mkdtemp(join(this.parentDirectory, 'canvas-video-upscale-'));
      }
      signal?.throwIfAborted();
      path = join(this.directory, `video-${++this.nextFile}`);
      this.paths.add(path);
      let size = 0;
      const countBytes = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.byteLength;
          if (size > expectedSize) {
            callback(new FrozenVideoLengthError('stored video exceeds its frozen byte length'));
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(source, countBytes, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
        signal,
      });
      if (size !== expectedSize) {
        throw new FrozenVideoLengthError('stored video does not match its frozen byte length');
      }
      const file = await openAsBlob(path, { type: mimeType });
      signal?.throwIfAborted();
      if (file.size !== expectedSize) {
        throw new FrozenVideoLengthError('stored video does not match its frozen byte length');
      }
      return file;
    } catch (error) {
      if (!source.destroyed) source.destroy();
      const partialPath = path;
      if (partialPath) {
        // 清除部分内容。删除失败时保留路径，交给 close() 再试。
        await rm(partialPath, { force: true }).then(
          () => this.paths.delete(partialPath),
          () => undefined,
        );
      }
      signal?.throwIfAborted();
      if (error instanceof FrozenVideoLengthError) throw error;
      // 文件系统与流错误可能带本地路径或对象地址。
      throw new Error('cannot stage the frozen video for upload');
    }
  }

  close(): Promise<void> {
    this.closing ??= this.removeOwnedFiles();
    return this.closing;
  }

  private async removeOwnedFiles(): Promise<void> {
    await Promise.allSettled(
      [...this.paths].map(async (path) => {
        await rm(path, { force: true });
        this.paths.delete(path);
      }),
    );
    if (this.paths.size) throw new Error('cannot clean up staged video files');
    if (this.directory) {
      await rmdir(this.directory);
      this.directory = undefined;
    }
  }
}
