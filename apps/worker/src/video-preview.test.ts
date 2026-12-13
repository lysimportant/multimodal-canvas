import { open, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { WorkerFfmpegVideoPreviewGenerator, type VideoPreviewInput } from './video-preview';

const sourceSize = 10 * 1024 * 1024;
let sourceDirectory: string;
let sourcePath: string;

describe('WorkerFfmpegVideoPreviewGenerator', () => {
  beforeAll(async () => {
    sourceDirectory = await mkdtemp(join(tmpdir(), 'worker-video-preview-test-'));
    sourcePath = join(sourceDirectory, 'synthetic-source.mp4');
    const sourceFile = await open(sourcePath, 'w');
    try {
      await sourceFile.truncate(sourceSize);
    } finally {
      await sourceFile.close();
    }
  });

  afterAll(async () => {
    await rm(sourceDirectory, { recursive: true, force: true });
  });

  it.each([
    {
      width: 1920,
      height: 1080,
      orientation: 'landscape',
      scaleFilter:
        "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    },
    {
      width: 1080,
      height: 1920,
      orientation: 'portrait',
      scaleFilter:
        "scale=w='min(720,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    },
    {
      width: 1080,
      height: 1080,
      orientation: 'square',
      scaleFilter:
        "scale=w='min(720,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    },
    {
      width: 640,
      height: 360,
      orientation: 'small landscape',
      scaleFilter:
        "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    },
  ])(
    'makes a bounded Faststart preview with even dimensions and no upscaling ($orientation)',
    async ({ width, height, scaleFilter }) => {
      const output = Buffer.from('synthetic-mp4-preview');
      const runner = vi.fn(async (_binary: string, args: string[], _timeoutMs: number) => {
        await writeFile(args.at(-1)!, output, { flag: 'wx' });
      });
      const input = createInput({ width, height, audioStreamCount: 1 });
      const generator = new WorkerFfmpegVideoPreviewGenerator({ runner });

      const preview = await generator.generate(input);

      expect(preview).toEqual({ mimeType: 'video/mp4', content: output });
      expect((await stat(sourcePath)).size).toBe(sourceSize);
      expect(runner).toHaveBeenCalledOnce();
      const [binary, args, timeout] = runner.mock.calls[0]!;
      expect(binary).toBe('ffmpeg');
      expect(timeout).toBe(60_000);
      expect(args).toContain('+faststart');
      expect(args).toContain('0:a?');
      expect(args).toContain('aac');
      expect(args).toContain(scaleFilter);
      expect(args).toContain('-pix_fmt');
      expect(args).toContain('yuv420p');
      expect(args).toContain('-fs');
    },
  );

  it('skips small, low-bitrate and oversized-duration sources before running FFmpeg', async () => {
    const runner = vi.fn(async () => undefined);
    const generator = new WorkerFfmpegVideoPreviewGenerator({ runner });

    await expect(generator.generate(createInput({ sizeBytes: 1024 }))).resolves.toBeUndefined();
    await expect(generator.generate(createInput({ durationSeconds: 60 }))).resolves.toBeUndefined();
    await expect(
      generator.generate(createInput({ sizeBytes: 100 * 1024 * 1024, durationSeconds: 500 })),
    ).resolves.toBeUndefined();

    expect(runner).not.toHaveBeenCalled();
  });

  it('discards output without meaningful savings and removes its temporary directory', async () => {
    let outputPath = '';
    const runner = vi.fn(async (_binary: string, args: string[]) => {
      outputPath = args.at(-1)!;
      await writeFile(outputPath, Buffer.alloc(Math.floor(sourceSize * 0.9)), { flag: 'wx' });
    });
    const generator = new WorkerFfmpegVideoPreviewGenerator({ runner });

    await expect(generator.generate(createInput())).resolves.toBeUndefined();
    await expect(stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('degrades on FFmpeg timeout/failure and cleans temporary files', async () => {
    let outputPath = '';
    const runner = vi.fn(async (_binary: string, args: string[], timeoutMs: number) => {
      outputPath = args.at(-1)!;
      expect(timeoutMs).toBe(1234);
      throw new Error('synthetic timeout');
    });
    const generator = new WorkerFfmpegVideoPreviewGenerator({ timeoutMs: 1234, runner });

    await expect(generator.generate(createInput())).resolves.toBeUndefined();
    await expect(stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not exceed one concurrent preview transcode', async () => {
    let markStarted!: () => void;
    let releaseRunner!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const blocked = new Promise<void>((resolve) => (releaseRunner = resolve));
    const firstRunner = vi.fn(async (_binary: string, args: string[]) => {
      markStarted();
      await blocked;
      await writeFile(args.at(-1)!, Buffer.from('preview'), { flag: 'wx' });
    });
    const first = new WorkerFfmpegVideoPreviewGenerator({ runner: firstRunner });
    const secondRunner = vi.fn(async () => undefined);
    const second = new WorkerFfmpegVideoPreviewGenerator({ runner: secondRunner });

    const pending = first.generate(createInput());
    await started;
    await expect(second.generate(createInput())).resolves.toBeUndefined();
    releaseRunner();
    await expect(pending).resolves.toMatchObject({ mimeType: 'video/mp4' });
    expect(secondRunner).not.toHaveBeenCalled();
  });
});

function createInput(
  overrides: Partial<VideoPreviewInput['probe'] & Pick<VideoPreviewInput, 'sizeBytes'>> = {},
): VideoPreviewInput {
  const { sizeBytes = sourceSize, ...probeOverrides } = overrides;
  return {
    filePath: sourcePath,
    mimeType: 'video/mp4',
    sizeBytes,
    probe: {
      durationSeconds: 20,
      width: 1920,
      height: 1080,
      audioStreamCount: 0,
      ...probeOverrides,
    },
  };
}
