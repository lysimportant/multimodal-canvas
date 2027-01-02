import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  FfmpegMediaDerivativeGenerator,
  FfprobeMediaMetadataExtractor,
  NoopMediaDerivativeGenerator,
  NoopMediaMetadataExtractor,
} from './media';

// Small, solid-color images encoded in each supported format.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNkZIACJhiDAQAATwAFQFgLSwAAAABJRU5ErkJggg==',
  'base64',
);
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAEAAcBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AAH//2Q==',
  'base64',
);
const progressiveJpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wgALCAAEAAcBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//aAAgBAQAAAAE//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=',
  'base64',
);
const webp = Buffer.from(
  'UklGRiYAAABXRUJQVlA4IBoAAAAwAQCdASoFAAQAAUAmJaQAA3AA/v03NWgoAA==',
  'base64',
);
const losslessWebp = Buffer.from('UklGRhoAAABXRUJQVlA4TA4AAAAvBMAAAAcQGf0PRET/Aw==', 'base64');
const extendedWebp = Buffer.from(
  'UklGRkoAAABXRUJQVlA4WAoAAAAQAAAABAAAAwAAQUxQSAkAAAABBxAREYiI/gcAVlA4IBoAAAAwAQCdASoFAAQAAUAmJaQAA3AA/v03NWgoAA==',
  'base64',
);

describe('controlled local media sources', () => {
  it('probes and generates image previews directly from a file without a Buffer input', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-media-source-test-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const localSource = join(directory, 'source.png');
    await writeFile(localSource, png);
    const input = { localSource, mimeType: 'image/png', mediaType: 'image' } as const;
    const extractor = new FfprobeMediaMetadataExtractor({
      runner: async (_binary, args) => {
        expect(args.at(-1)).toBe(localSource);
        return JSON.stringify({ streams: [{ codec_name: 'png', width: 3, height: 2 }] });
      },
    });
    const generator = new FfmpegMediaDerivativeGenerator({
      runner: async (_binary, args) => {
        expect(args[args.indexOf('-i') + 1]).toBe(localSource);
        return jpeg;
      },
    });

    await expect(extractor.extract(input)).resolves.toEqual({ codec: 'png', width: 3, height: 2 });
    await expect(generator.generate(input)).resolves.toEqual([
      { kind: 'thumbnail', mimeType: 'image/jpeg', content: jpeg },
    ]);
    await expect(readFile(localSource)).resolves.toEqual(png);
  });

  it('rejects relative file paths before starting a media tool', async () => {
    const runner = vi.fn();
    const extractor = new FfprobeMediaMetadataExtractor({ runner });
    await expect(
      extractor.extract({ localSource: 'source.mp4', mimeType: 'video/mp4', mediaType: 'video' }),
    ).rejects.toThrow('absolute file path');
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('media cancellation', () => {
  it('rejects a pre-aborted request even when image headers can be read directly', async () => {
    const signal = AbortSignal.abort();
    const input = { content: png, mimeType: 'image/png', mediaType: 'image', signal } as const;
    await expect(new FfprobeMediaMetadataExtractor().extract(input)).rejects.toBe(signal.reason);
    await expect(new FfmpegMediaDerivativeGenerator().generate(input)).rejects.toBe(signal.reason);
  });

  it.each(['probe', 'derivatives'] as const)(
    'forwards cancellation to the %s runner and removes the staging directory',
    async (purpose) => {
      const controller = new AbortController();
      const { signal } = controller;
      let directory = '';
      const runner = vi.fn(
        async (_binary: string, args: string[], _timeoutMs: number, runnerSignal?: AbortSignal) => {
          const sourcePath = purpose === 'probe' ? args.at(-1)! : args[args.indexOf('-i') + 1]!;
          directory = dirname(sourcePath);
          await access(sourcePath);
          expect(runnerSignal).toBe(signal);
          return new Promise<never>((_resolve, reject) => {
            runnerSignal!.addEventListener('abort', () => reject(runnerSignal!.reason), {
              once: true,
            });
            controller.abort();
          });
        },
      );
      const input = {
        content: Buffer.from('synthetic video'),
        mimeType: 'video/mp4',
        mediaType: 'video',
        signal,
      } as const;
      const result =
        purpose === 'probe'
          ? new FfprobeMediaMetadataExtractor({ runner }).extract(input)
          : new FfmpegMediaDerivativeGenerator({ runner }).generate(input);

      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(runner).toHaveBeenCalledOnce();
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
});

describe('shared local media process queue', () => {
  it('starts both tools in FIFO order, spends the waiting budget and releases failed slots', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const slots = Math.min(4, Math.max(1, availableParallelism()));
    const input = {
      localSource: join(tmpdir(), 'synthetic-queue-source.mp4'),
      mimeType: 'video/mp4',
      mediaType: 'video',
    } as const;
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    const starts: string[] = [];
    const slowProbe = vi.fn(async () => {
      await running;
      throw new Error('synthetic probe failure');
    });
    const preview = vi.fn(async (_binary: string, _args: string[], _timeoutMs: number) => {
      starts.push('preview');
      return jpeg;
    });
    const finalProbe = vi.fn(async () => {
      starts.push('probe');
      return '{}';
    });
    const forbidden = vi.fn(async () => '{}');
    const controller = new AbortController();
    const cancelReason = new Error('synthetic cancellation');

    try {
      const extractor = new FfprobeMediaMetadataExtractor({ runner: slowProbe });
      const incumbents = Promise.allSettled(
        Array.from({ length: slots }, () => extractor.extract(input)),
      );
      const canceled = new FfprobeMediaMetadataExtractor({ runner: forbidden }).extract({
        ...input,
        signal: controller.signal,
      });
      const expired = new FfprobeMediaMetadataExtractor({
        timeoutMs: 20,
        runner: forbidden,
      }).extract(input);
      const next = new FfmpegMediaDerivativeGenerator({ timeoutMs: 100, runner: preview }).generate(
        input,
      );
      const last = new FfprobeMediaMetadataExtractor({ runner: finalProbe }).extract(input);
      const checkCanceled = expect(canceled).rejects.toBe(cancelReason);
      const checkExpired = expect(expired).rejects.toThrow('timed out in queue');
      expect(slowProbe).toHaveBeenCalledTimes(slots);
      expect(starts).toEqual([]);

      controller.abort(cancelReason);
      await vi.advanceTimersByTimeAsync(30);
      await checkExpired;
      await checkCanceled;
      expect(forbidden).not.toHaveBeenCalled();
      expect(starts).toEqual([]);

      release();
      const outcomes = await incumbents;
      expect(outcomes.every((outcome) => outcome.status === 'rejected')).toBe(true);
      await expect(next).resolves.toEqual([
        { kind: 'poster', mimeType: 'image/jpeg', content: jpeg },
      ]);
      await expect(last).resolves.toEqual({});
      expect(starts).toEqual(['preview', 'probe']);
      expect(preview).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Array), 70);
      expect(forbidden).not.toHaveBeenCalled();
    } finally {
      release();
      vi.useRealTimers();
    }
  });
});

describe('media metadata extraction', () => {
  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects an unsafe subprocess timeout %s',
    (timeoutMs) => {
      expect(() => new FfprobeMediaMetadataExtractor({ timeoutMs })).toThrow('timeout');
      expect(() => new FfmpegMediaDerivativeGenerator({ timeoutMs })).toThrow('timeout');
    },
  );

  it('cleans the actual temporary directory after a runner failure', async () => {
    let directory = '';
    const extractor = new FfprobeMediaMetadataExtractor({
      runner: async (_binary, args) => {
        directory = dirname(args.at(-1)!);
        await access(args.at(-1)!);
        expect(args).toEqual(expect.arrayContaining(['-protocol_whitelist', 'file,pipe']));
        throw new Error('probe failure');
      },
    });
    await expect(
      extractor.extract({
        content: Buffer.from('media'),
        mimeType: 'video/mp4',
        mediaType: 'video',
      }),
    ).rejects.toThrow('probe failure');
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('returns an empty metadata object for the no-op extractor', async () => {
    await expect(
      new NoopMediaMetadataExtractor().extract({
        content: Buffer.from('text'),
        mimeType: 'text/plain',
        mediaType: 'text',
      }),
    ).resolves.toEqual({});
  });

  it.each([
    ['PNG', png, 'image/png', 'png', 3, 2],
    ['JPEG', jpeg, 'image/jpeg', 'mjpeg', 7, 4],
    ['progressive JPEG', progressiveJpeg, 'image/jpeg', 'mjpeg', 7, 4],
    ['lossy WebP', webp, 'image/webp', 'webp', 5, 4],
    ['lossless WebP', losslessWebp, 'image/webp', 'webp', 5, 4],
    ['extended WebP', extendedWebp, 'image/webp', 'webp', 5, 4],
  ] as const)(
    'reads %s dimensions without starting ffprobe',
    async (_name, content, mimeType, codec, width, height) => {
      const runner = vi.fn().mockRejectedValue(new Error('unexpected ffprobe call'));
      const extractor = new FfprobeMediaMetadataExtractor({ runner });
      await expect(extractor.extract({ content, mimeType, mediaType: 'image' })).resolves.toEqual({
        codec,
        width,
        height,
        probeSizeBytes: content.length,
      });
      expect(runner).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['PNG', png, 'image/png'],
    ['JPEG', jpeg, 'image/jpeg'],
    ['WebP', webp, 'image/webp'],
  ] as const)(
    'falls back to ffprobe for truncated %s headers or payloads',
    async (_name, content, mimeType) => {
      const runner = vi.fn().mockResolvedValue('{}');
      const extractor = new FfprobeMediaMetadataExtractor({ runner });
      for (const truncated of [content.subarray(0, 8), content.subarray(0, content.length - 1)]) {
        await expect(
          extractor.extract({ content: truncated, mimeType, mediaType: 'image' }),
        ).resolves.toEqual({});
      }
      expect(runner).toHaveBeenCalledTimes(2);
    },
  );

  it('falls back on invalid dimensions, lengths, mismatched MIME and oversized headers', async () => {
    const zeroWidthPng = Buffer.from(png);
    zeroWidthPng.writeUInt32BE(0, 16);
    zeroWidthPng.writeUInt32BE(crc32(zeroWidthPng.subarray(12, 29)), 29);
    const pngAnimationControl = Buffer.from('000000086163544c000000020000000000000000', 'hex');
    pngAnimationControl.writeUInt32BE(crc32(pngAnimationControl.subarray(4, 16)), 16);
    const animatedPng = Buffer.concat([png.subarray(0, 33), pngAnimationControl, png.subarray(33)]);
    const invalidJpegSegment = Buffer.from(jpeg);
    invalidJpegSegment.writeUInt16BE(1, 4);
    const largeJpegSegment = Buffer.alloc(65537);
    largeJpegSegment.writeUInt32BE(0xffe1ffff);
    const largeJpeg = Buffer.concat([
      jpeg.subarray(0, 2),
      ...Array<Buffer>(5).fill(largeJpegSegment),
      jpeg.subarray(2),
    ]);
    const invalidWebpChunk = Buffer.from(webp);
    invalidWebpChunk.writeUInt32LE(0xffffffff, 16);
    const invalidWebpCanvas = Buffer.from(extendedWebp);
    invalidWebpCanvas[24]++;
    const animatedWebp = Buffer.from(extendedWebp);
    animatedWebp[20] |= 0x02;
    const runner = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ format: { format_name: 'fallback' } }));
    const extractor = new FfprobeMediaMetadataExtractor({ runner });

    for (const [content, mimeType] of [
      [zeroWidthPng, 'image/png'],
      [animatedPng, 'image/png'],
      [invalidJpegSegment, 'image/jpeg'],
      [largeJpeg, 'image/jpeg'],
      [invalidWebpChunk, 'image/webp'],
      [invalidWebpCanvas, 'image/webp'],
      [animatedWebp, 'image/webp'],
      [png, 'image/jpeg'],
      [png, 'image/avif'],
    ] as const) {
      await expect(extractor.extract({ content, mimeType, mediaType: 'image' })).resolves.toEqual({
        format: 'fallback',
      });
    }
    expect(runner).toHaveBeenCalledTimes(9);
  });

  it('normalizes ffprobe format and stream fields', async () => {
    const extractor = new FfprobeMediaMetadataExtractor({
      runner: async (_binary, args) => {
        expect(args[0]).toBe('-v');
        expect(args.slice(-3, -1)).toEqual(['-threads', '1']);
        expect(args.at(-1)).toMatch(/input\.mp4$/);
        return JSON.stringify({
          format: { format_name: 'mov,mp4', duration: '12.5', size: '2048' },
          streams: [
            {
              codec_type: 'video',
              codec_name: 'h264',
              width: 1920,
              height: 1080,
              r_frame_rate: '30000/1001',
            },
          ],
        });
      },
    });

    await expect(
      extractor.extract({
        content: Buffer.from('bytes'),
        mimeType: 'video/mp4',
        mediaType: 'video',
      }),
    ).resolves.toEqual({
      format: 'mov,mp4',
      durationSeconds: 12.5,
      probeSizeBytes: 2048,
      codec: 'h264',
      width: 1920,
      height: 1080,
      frameRate: 29.97003,
    });
  });

  it('rejects malformed ffprobe output while cleaning up temporary files', async () => {
    const extractor = new FfprobeMediaMetadataExtractor({ runner: async () => '{' });
    await expect(
      extractor.extract({
        content: Buffer.from('bytes'),
        mimeType: 'audio/mpeg',
        mediaType: 'audio',
      }),
    ).rejects.toThrow(SyntaxError);
  });
});

describe('media derivative generation', () => {
  it('does not report an empty preview as successfully generated', async () => {
    const generator = new FfmpegMediaDerivativeGenerator({ runner: async () => Buffer.alloc(0) });
    await expect(
      generator.generate({
        content: Buffer.from('media'),
        mimeType: 'image/png',
        mediaType: 'image',
      }),
    ).rejects.toThrow('output is empty');
  });
  it('keeps the no-op generator empty when ffmpeg is unavailable', async () => {
    await expect(
      new NoopMediaDerivativeGenerator().generate({
        content: Buffer.from('bytes'),
        mimeType: 'image/png',
        mediaType: 'image',
      }),
    ).resolves.toEqual([]);
  });

  it.each([
    {
      mediaType: 'image',
      mimeType: 'image/png',
      filename: 'input.png',
      filterThreads: '-filter_threads',
      filterArgs: [
        '-vf',
        "scale=w='max(1,trunc(iw*min(1,640/max(iw,ih))))':h='max(1,trunc(ih*min(1,640/max(iw,ih))))'",
      ],
      kind: 'thumbnail',
      outputMimeType: 'image/jpeg',
      outputFormat: ['-f', 'mjpeg'],
    },
    {
      mediaType: 'video',
      mimeType: 'video/mp4',
      filename: 'input.mp4',
      filterThreads: '-filter_threads',
      filterArgs: ['-vf', 'scale=640:-2'],
      kind: 'poster',
      outputMimeType: 'image/jpeg',
      outputFormat: ['-f', 'mjpeg'],
    },
    {
      mediaType: 'audio',
      mimeType: 'audio/mpeg',
      filename: 'input.mpeg',
      filterThreads: '-filter_complex_threads',
      filterArgs: [
        '-filter_complex',
        'aformat=channel_layouts=mono,showwavespic=s=640x160:colors=4f8f8b',
      ],
      kind: 'waveform',
      outputMimeType: 'image/png',
      outputFormat: ['-c:v', 'png', '-f', 'image2pipe'],
    },
  ] as const)(
    'limits $mediaType decoding, filtering and encoding to one thread',
    async (example) => {
      const input = Buffer.from('input');
      const content = Buffer.from('derivative');
      let sourcePath = '';
      const runner = vi.fn(async (_binary: string, args: string[]) => {
        sourcePath = args[args.indexOf('-i') + 1]!;
        expect(basename(sourcePath)).toBe(example.filename);
        expect(await readFile(sourcePath)).toEqual(input);
        return content;
      });
      const generator = new FfmpegMediaDerivativeGenerator({ binary: 'fixture-ffmpeg', runner });

      await expect(
        generator.generate({
          content: input,
          mimeType: example.mimeType,
          mediaType: example.mediaType,
        }),
      ).resolves.toEqual([{ kind: example.kind, mimeType: example.outputMimeType, content }]);
      expect(runner).toHaveBeenCalledExactlyOnceWith(
        'fixture-ffmpeg',
        [
          '-v',
          'error',
          '-nostdin',
          example.filterThreads,
          '1',
          '-protocol_whitelist',
          'file,pipe',
          ...(example.mediaType === 'video' ? ['-ss', '0'] : []),
          '-threads',
          '1',
          '-i',
          sourcePath,
          ...example.filterArgs,
          '-frames:v',
          '1',
          '-threads',
          '1',
          ...example.outputFormat,
          'pipe:1',
        ],
        30_000,
      );
      await expect(access(dirname(sourcePath))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
});

describe.skipIf(process.env.MEDIA_REAL_TESTS !== 'true')('图片缩略图真实尺寸上限', () => {
  it.each([
    [1920, 1080, 640, 360],
    [1080, 1920, 360, 640],
    [80, 60, 80, 60],
    [640, 640, 640, 640],
    [641, 359, 640, 358],
    [1, 1000, 1, 640],
    [1, 1, 1, 1],
  ])(
    '%ix%i 缩放为 %ix%i，不放大且长边封顶',
    async (width, height, expectedWidth, expectedHeight) => {
      const content = Buffer.concat([
        Buffer.from(`P6\n${width} ${height}\n255\n`),
        Buffer.alloc(width * height * 3, 120),
      ]);
      const [thumbnail] = await new FfmpegMediaDerivativeGenerator().generate({
        content,
        mimeType: 'image/ppm',
        mediaType: 'image',
      });
      const metadata = await new FfprobeMediaMetadataExtractor().extract({
        ...thumbnail,
        mediaType: 'image',
      });
      expect(metadata).toMatchObject({
        width: expectedWidth,
        height: expectedHeight,
        codec: 'mjpeg',
      });
      expect(Math.max(expectedWidth, expectedHeight)).toBeLessThanOrEqual(640);
      expect(expectedWidth).toBeLessThanOrEqual(width);
      expect(expectedHeight).toBeLessThanOrEqual(height);
    },
  );
});
