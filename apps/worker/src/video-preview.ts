import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveArchiveTempDirectory } from './archive-temp-directory.js';

const execFile = promisify(execFileCallback);
const PREVIEW_MIME_TYPE = 'video/mp4' as const;
const PREVIEW_TIMEOUT_MS = 60_000;
const MIN_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_MEMORY_SOURCE_BYTES = 256 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
const MIN_SOURCE_BITRATE = 1_500_000;
const MIN_SAVING_RATIO = 0.9;
const MAX_DIMENSION = 16_384;
const VIDEO_BITRATE = 1_100_000;
const AUDIO_BITRATE = 128_000;
const MAX_OUTPUT_HEADROOM_BYTES = 4 * 1024 * 1024;

/** Only populated from the archiver's successful local ffprobe result. */
export type TrustedVideoPreviewProbe = {
  durationSeconds: number;
  width: number;
  height: number;
  audioStreamCount: number;
};

export type VideoPreviewInput = {
  content?: Buffer;
  filePath?: string;
  mimeType: string;
  sizeBytes: number;
  probe: TrustedVideoPreviewProbe;
};

export type GeneratedVideoPreview = {
  mimeType: typeof PREVIEW_MIME_TYPE;
  content: Buffer;
};

export interface VideoPreviewGenerator {
  generate(input: VideoPreviewInput): Promise<GeneratedVideoPreview | undefined>;
}

export type VideoPreviewRunner = (
  binary: string,
  args: string[],
  timeoutMs: number,
) => Promise<void>;

let previewInFlight = false;

/** A bounded, best-effort 720p MP4 derivative. It never fetches or mutates the source. */
export class WorkerFfmpegVideoPreviewGenerator implements VideoPreviewGenerator {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly runner: VideoPreviewRunner;
  private readonly archiveDirectory: string;

  constructor(
    options: {
      binary?: string;
      timeoutMs?: number;
      runner?: VideoPreviewRunner;
      archiveDirectory?: string;
    } = {},
  ) {
    this.binary = options.binary ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
    this.timeoutMs = positiveLimit(options.timeoutMs ?? PREVIEW_TIMEOUT_MS);
    this.runner = options.runner ?? runFfmpeg;
    this.archiveDirectory = resolveArchiveTempDirectory(options.archiveDirectory);
  }

  async generate(input: VideoPreviewInput): Promise<GeneratedVideoPreview | undefined> {
    if (previewInFlight || !isEligible(input)) return undefined;
    previewInFlight = true;
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(this.archiveDirectory, 'multimodal-canvas-video-preview-'));
      const source = input.filePath ?? join(directory, 'source.bin');
      if (input.filePath) {
        const sourceStat = await stat(input.filePath);
        if (!sourceStat.isFile() || sourceStat.size !== input.sizeBytes) return undefined;
      } else {
        if (!input.content) return undefined;
        await writeFile(source, input.content, { flag: 'wx' });
      }

      const output = join(directory, 'preview.mp4');
      const outputLimit = Math.min(
        MAX_PREVIEW_BYTES,
        Math.floor(input.sizeBytes * MIN_SAVING_RATIO),
      );
      await this.runner(
        this.binary,
        [
          '-v',
          'error',
          '-nostdin',
          '-filter_threads',
          '1',
          '-protocol_whitelist',
          'file,pipe',
          '-threads',
          '1',
          '-i',
          source,
          '-map',
          '0:v:0',
          ...(input.probe.audioStreamCount > 0 ? ['-map', '0:a?'] : []),
          '-vf',
          previewScaleFilter(input.probe),
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'veryfast',
          '-b:v',
          '900k',
          '-maxrate',
          '1100k',
          '-bufsize',
          '2200k',
          '-threads',
          '2',
          ...(input.probe.audioStreamCount > 0 ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
          '-movflags',
          '+faststart',
          '-fs',
          String(outputLimit),
          '-f',
          'mp4',
          output,
        ],
        this.timeoutMs,
      );

      const outputStat = await stat(output).catch(() => undefined);
      if (
        !outputStat?.isFile() ||
        outputStat.size === 0 ||
        outputStat.size >= outputLimit ||
        outputStat.size > MAX_PREVIEW_BYTES ||
        outputStat.size > input.sizeBytes * MIN_SAVING_RATIO
      ) {
        return undefined;
      }
      return { mimeType: PREVIEW_MIME_TYPE, content: await readFile(output) };
    } catch {
      return undefined;
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      previewInFlight = false;
    }
  }
}

function previewScaleFilter(probe: Pick<TrustedVideoPreviewProbe, 'width' | 'height'>): string {
  const maxWidth = probe.width > probe.height ? 1280 : 720;
  const maxHeight = probe.height > probe.width ? 1280 : 720;
  return `scale=w='min(${maxWidth},iw)':h='min(${maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

function isEligible(input: VideoPreviewInput): boolean {
  const { probe, sizeBytes } = input;
  if (
    (!input.filePath && !input.content) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < MIN_SOURCE_BYTES ||
    (input.content !== undefined && input.content.byteLength !== sizeBytes) ||
    (input.content !== undefined && sizeBytes > MAX_MEMORY_SOURCE_BYTES) ||
    !Number.isFinite(probe.durationSeconds) ||
    probe.durationSeconds <= 0 ||
    !Number.isInteger(probe.width) ||
    !Number.isInteger(probe.height) ||
    probe.width < 2 ||
    probe.height < 2 ||
    probe.width > MAX_DIMENSION ||
    probe.height > MAX_DIMENSION ||
    !Number.isSafeInteger(probe.audioStreamCount) ||
    probe.audioStreamCount < 0
  ) {
    return false;
  }
  const sourceBitrate = (sizeBytes * 8) / probe.durationSeconds;
  const estimatedOutputBytes =
    (probe.durationSeconds * (VIDEO_BITRATE + probe.audioStreamCount * AUDIO_BITRATE)) / 8 +
    MAX_OUTPUT_HEADROOM_BYTES;
  return sourceBitrate > MIN_SOURCE_BITRATE && estimatedOutputBytes <= MAX_PREVIEW_BYTES;
}

async function runFfmpeg(binary: string, args: string[], timeoutMs: number): Promise<void> {
  await execFile(binary, args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
}

function positiveLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 120_000) {
    throw new Error('invalid video preview timeout');
  }
  return value;
}
