import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { extractLastDecodableFrame } from './final-frame-extract';

describe('extractLastDecodableFrame', () => {
  it('keeps the last successful seek window and does not use a starting poster seek', async () => {
    const windows: string[] = [];
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const runner = vi.fn(async (_binary: string, args: string[], _timeoutMs: number) => {
      const sseof = args[args.indexOf('-sseof') + 1];
      windows.push(sseof);
      if (sseof === '-0.25') throw new Error('too close to damaged tail');
      const output = args.at(-1);
      if (!output || output.startsWith('-')) throw new Error('missing output file');
      await writeFile(output, jpeg);
    });
    const result = await extractLastDecodableFrame({
      content: Buffer.from('fake-video'),
      mimeType: 'video/mp4',
      binary: 'ffmpeg',
      timeoutMs: 1000,
      runner,
    });
    expect(windows).toEqual(['-0.25', '-1']);
    expect(result).toMatchObject({ mimeType: 'image/jpeg', seekWindowSeconds: 1 });
    expect(result.content.equals(jpeg)).toBe(true);
    expect(windows.every((value) => value.startsWith('-'))).toBe(true);
    for (const [binary, args, timeout] of runner.mock.calls) {
      expect(binary).toBe('ffmpeg');
      expect(timeout).toBe(1000);
      const inputIndex = args.indexOf('-i');
      expect(args.slice(3, inputIndex)).toEqual([
        '-filter_threads',
        '1',
        '-protocol_whitelist',
        'file,pipe',
        '-sseof',
        expect.stringMatching(/^-/),
        '-threads',
        '1',
      ]);
      expect(args.slice(inputIndex + 2, -1)).toEqual([
        '-an',
        '-vf',
        'scale=640:-2',
        '-threads',
        '1',
        '-update',
        '1',
        '-q:v',
        '3',
        '-y',
      ]);
    }
  });

  it('fails closed after every seek window without exposing tool stderr', async () => {
    const archiveDirectory = await mkdtemp(join(tmpdir(), 'canvas-final-frame-test-'));
    const runner = vi.fn(async (_binary: string, args: string[]) => {
      await writeFile(args.at(-1)!, 'synthetic partial JPEG');
      throw new Error('synthetic stderr');
    });
    try {
      await expect(
        extractLastDecodableFrame({
          content: Buffer.from('fake-video'),
          mimeType: 'video/mp4',
          binary: 'ffmpeg',
          timeoutMs: 1000,
          archiveDirectory,
          runner,
        }),
      ).rejects.toThrow('final frame extraction failed or timed out');
      expect(runner).toHaveBeenCalledTimes(3);
      for (const [, args] of runner.mock.calls) {
        expect(dirname(dirname(args.at(-1)!))).toBe(archiveDirectory);
      }
      expect(await readdir(archiveDirectory)).toEqual([]);
    } finally {
      await rmdir(archiveDirectory);
    }
  });

  it('rejects an unavailable configured directory before running FFmpeg', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-final-frame-missing-'));
    const runner = vi.fn(async () => undefined);
    try {
      await expect(
        extractLastDecodableFrame({
          content: Buffer.from('fake-video'),
          mimeType: 'video/mp4',
          binary: 'ffmpeg',
          timeoutMs: 1000,
          archiveDirectory: join(directory, 'missing'),
          runner,
        }),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(runner).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rmdir(directory);
    }
  });
});
