import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VideoUpscaleTemporaryFiles } from './video-upscale-temporary-files';

describe('视频超分临时文件', () => {
  let parent: string;
  let files: VideoUpscaleTemporaryFiles;

  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), 'canvas-video-upscale-test-'));
    files = new VideoUpscaleTemporaryFiles(parent);
  });

  afterEach(async () => {
    await files.close();
    await rmdir(parent);
  });

  it('保存精确冻结长度并通过文件 Blob 读取，关闭后删除文件和目录', async () => {
    const source = Readable.from([Buffer.from([0, 255]), Buffer.from([128, 1, 9])]);
    const file = await files.write(source, 5, 'video/mp4');
    expect(file.type).toBe('video/mp4');
    expect(file.size).toBe(5);
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 255, 128, 1, 9]);
    expect(await readdir(parent)).toHaveLength(1);
    await Promise.all([files.close(), files.close()]);
    expect(await readdir(parent)).toEqual([]);
    await expect(file.arrayBuffer()).rejects.toThrow();
  });

  it.each([
    ['少一个字节', [Buffer.from([1, 2])], 'does not match its frozen byte length'],
    ['多一个字节', [Buffer.from([1, 2]), Buffer.from([3, 4])], 'exceeds its frozen byte length'],
  ] as const)('拒绝%s并立即移除部分文件', async (_label, chunks, message) => {
    const source = Readable.from(chunks);
    await expect(files.write(source, 3, 'video/mp4')).rejects.toThrow(message);
    expect(source.destroyed).toBe(true);
    const [directory] = await readdir(parent);
    expect(await readdir(join(parent, directory!))).toEqual([]);
    await files.close();
    expect(await readdir(parent)).toEqual([]);
  });

  it('中止异常流，错误中不携带原始对象地址', async () => {
    const source = Readable.from(
      (async function* () {
        yield Buffer.from([1]);
        throw new Error('private synthetic object address');
      })(),
    );
    await expect(files.write(source, 2, 'video/mp4')).rejects.toThrow(
      /^cannot stage the frozen video for upload$/,
    );
    expect(source.destroyed).toBe(true);
    await files.close();
    expect(await readdir(parent)).toEqual([]);
  });

  it('取消时中断仍在读取的源流并移除本地内容', async () => {
    const controller = new AbortController();
    const source = new Readable({
      read() {
        this.push(Buffer.from([1]));
        controller.abort();
      },
    });
    await expect(files.write(source, 10, 'video/mp4', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(source.destroyed).toBe(true);
    await files.close();
    expect(await readdir(parent)).toEqual([]);
  });
});
