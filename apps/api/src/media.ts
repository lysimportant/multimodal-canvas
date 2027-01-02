import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { MediaType } from '@multimodal-canvas/domain';
import { readImageMetadata } from './image-metadata';

export type MediaProbeInput = {
  mimeType: string;
  mediaType: MediaType;
  /** 仅由服务器用受控的会话键或固定版本键构造的绝对文件路径。 */
  localSource?: string;
  signal?: AbortSignal;
} & ({ content: Buffer } | { content?: never; localSource: string });

export type MediaProbeMetadata = Record<string, unknown>;

/** 本地会话和归档任务直接读卷上文件，避免在容量有限的 /tmp 再写一整份视频。 */
async function withMediaSource<T>(
  input: MediaProbeInput,
  purpose: 'probe' | 'derivatives',
  run: (path: string, signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const { content, localSource, signal } = input;
  const runSource = async (path: string) => {
    signal?.throwIfAborted();
    const result = await (signal ? run(path, signal) : run(path));
    signal?.throwIfAborted();
    return result;
  };
  if (localSource) {
    if (!isAbsolute(localSource)) throw new Error('media source must be an absolute file path');
    return runSource(localSource);
  }
  if (content === undefined) throw new Error('media source is required');
  const directory = await mkdtemp(join(tmpdir(), `multimodal-canvas-${purpose}-`));
  const source = join(directory, `input${extensionForMime(input.mimeType, input.mediaType)}`);
  try {
    await writeFile(source, content, { flag: 'wx', signal });
    return await runSource(source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export interface MediaMetadataExtractor {
  extract(input: MediaProbeInput): Promise<MediaProbeMetadata>;
}

export type MediaDerivativeKind = 'thumbnail' | 'poster' | 'waveform';

export type MediaDerivative = {
  kind: MediaDerivativeKind;
  mimeType: string;
  content: Buffer;
};

export interface MediaDerivativeGenerator {
  generate(input: MediaProbeInput): Promise<MediaDerivative[]>;
}

/** No-op default keeps uploads usable when ffmpeg is not installed. */
export class NoopMediaDerivativeGenerator implements MediaDerivativeGenerator {
  async generate(_input: MediaProbeInput): Promise<MediaDerivative[]> {
    return [];
  }
}

/** No-op default keeps uploads usable when the optional media toolchain is absent. */
export class NoopMediaMetadataExtractor implements MediaMetadataExtractor {
  async extract(_input: MediaProbeInput): Promise<MediaProbeMetadata> {
    return {};
  }
}

type FfprobeResult = {
  format?: {
    format_name?: string;
    duration?: string | number;
    size?: string | number;
  };
  streams?: Array<{
    codec_name?: string;
    codec_type?: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    channels?: number;
    sample_rate?: string | number;
  }>;
};

type MediaRunner<T> = (
  binary: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<T>;

const mediaProcessSlots = Math.min(4, Math.max(1, availableParallelism()));
const pendingMediaProcesses = new Set<() => void>();
let activeMediaProcesses = 0;

function startPendingMediaProcesses() {
  for (const start of pendingMediaProcesses) {
    if (activeMediaProcesses >= mediaProcessSlots) break;
    start();
  }
}

/** 本机两个媒体工具共享并发预算。排队与执行使用同一超时。 */
function runMediaProcess<T>(
  run: (remainingMs: number) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const execute = async (remainingMs: number) => {
    activeMediaProcesses++;
    try {
      return await run(remainingMs);
    } finally {
      activeMediaProcesses--;
      startPendingMediaProcesses();
    }
  };
  if (activeMediaProcesses < mediaProcessSlots) return execute(timeoutMs);

  const deadline = performance.now() + timeoutMs;
  return new Promise<T>((resolve, reject) => {
    const remove = () => {
      pendingMediaProcesses.delete(start);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const expire = () => {
      remove();
      reject(new Error('media subprocess timed out in queue'));
    };
    const cancel = () => {
      remove();
      reject(signal?.reason);
    };
    const start = () => {
      if (signal?.aborted) {
        cancel();
        return;
      }
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        expire();
        return;
      }
      remove();
      void execute(remainingMs).then(resolve, reject);
    };
    const timer = setTimeout(expire, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    pendingMediaProcesses.add(start);
  });
}

function limitMediaRunner<T>(runner: MediaRunner<T>): MediaRunner<T> {
  return (binary, args, timeoutMs, ...signal) =>
    runMediaProcess(
      async (remainingMs) => runner(binary, args, remainingMs, ...signal),
      timeoutMs,
      ...signal,
    );
}

export type FfprobeMediaMetadataExtractorOptions = {
  binary?: string;
  timeoutMs?: number;
  runner?: MediaRunner<string>;
};

/** Reads common image headers directly and uses ffprobe for other media. */
export class FfprobeMediaMetadataExtractor implements MediaMetadataExtractor {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly runner: MediaRunner<string>;

  constructor(options: FfprobeMediaMetadataExtractorOptions = {}) {
    this.binary = options.binary ?? process.env.FFPROBE_PATH ?? 'ffprobe';
    this.timeoutMs = validateTimeout(options.timeoutMs ?? 10_000);
    this.runner = limitMediaRunner(options.runner ?? defaultFfprobeRunner);
  }

  async extract(input: MediaProbeInput): Promise<MediaProbeMetadata> {
    input.signal?.throwIfAborted();
    if (input.mediaType === 'image' && input.content !== undefined) {
      const metadata = readImageMetadata(input.content, input.mimeType);
      if (metadata) return metadata;
    }
    return withMediaSource(input, 'probe', async (filePath, ...signal) => {
      const stdout = await this.runner(
        this.binary,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-of',
          'json',
          '-show_format',
          '-show_streams',
          '-threads',
          '1',
          filePath,
        ],
        this.timeoutMs,
        ...signal,
      );
      return normalizeFfprobeOutput(JSON.parse(stdout) as FfprobeResult);
    });
  }
}

export type FfmpegMediaDerivativeGeneratorOptions = {
  binary?: string;
  timeoutMs?: number;
  runner?: MediaRunner<Buffer>;
};

/** Generates provider-neutral previews with the optional ffmpeg binary. */
export class FfmpegMediaDerivativeGenerator implements MediaDerivativeGenerator {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly runner: MediaRunner<Buffer>;

  constructor(options: FfmpegMediaDerivativeGeneratorOptions = {}) {
    this.binary = options.binary ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
    this.timeoutMs = validateTimeout(options.timeoutMs ?? 30_000);
    const runner = limitMediaRunner(options.runner ?? defaultFfmpegRunner);
    this.runner = async (...args) => {
      const content = await runner(...args);
      if (content.byteLength === 0) throw new Error('media derivative output is empty');
      return content;
    };
  }

  async generate(input: MediaProbeInput): Promise<MediaDerivative[]> {
    input.signal?.throwIfAborted();
    if (input.mediaType === 'text') return [];
    return withMediaSource<MediaDerivative[]>(input, 'derivatives', async (path, ...signal) => {
      const filterThreads =
        input.mediaType === 'audio' ? '-filter_complex_threads' : '-filter_threads';
      const commonArgs = [
        '-v',
        'error',
        '-nostdin',
        filterThreads,
        '1',
        '-protocol_whitelist',
        'file,pipe',
      ];
      const inputArgs = ['-threads', '1', '-i', path];
      const outputArgs = ['-frames:v', '1', '-threads', '1'];
      if (input.mediaType === 'image') {
        return [
          {
            kind: 'thumbnail',
            mimeType: 'image/jpeg',
            content: await this.runner(
              this.binary,
              [
                ...commonArgs,
                ...inputArgs,
                '-vf',
                // 长边不超过 640 像素；按源宽高同比缩小，禁止放大短图或拉长竖图。
                "scale=w='max(1,trunc(iw*min(1,640/max(iw,ih))))':h='max(1,trunc(ih*min(1,640/max(iw,ih))))'",
                ...outputArgs,
                '-f',
                'mjpeg',
                'pipe:1',
              ],
              this.timeoutMs,
              ...signal,
            ),
          },
        ];
      }
      if (input.mediaType === 'video') {
        return [
          {
            kind: 'poster',
            mimeType: 'image/jpeg',
            content: await this.runner(
              this.binary,
              [
                ...commonArgs,
                '-ss',
                '0',
                ...inputArgs,
                '-vf',
                'scale=640:-2',
                ...outputArgs,
                '-f',
                'mjpeg',
                'pipe:1',
              ],
              this.timeoutMs,
              ...signal,
            ),
          },
        ];
      }
      if (input.mediaType === 'audio') {
        return [
          {
            kind: 'waveform',
            mimeType: 'image/png',
            content: await this.runner(
              this.binary,
              [
                ...commonArgs,
                ...inputArgs,
                '-filter_complex',
                'aformat=channel_layouts=mono,showwavespic=s=640x160:colors=4f8f8b',
                ...outputArgs,
                '-c:v',
                'png',
                '-f',
                'image2pipe',
                'pipe:1',
              ],
              this.timeoutMs,
              ...signal,
            ),
          },
        ];
      }
      return [];
    });
  }
}

function normalizeFfprobeOutput(result: FfprobeResult): MediaProbeMetadata {
  const stream =
    result.streams?.find((candidate) => candidate.codec_type === 'video') ?? result.streams?.[0];
  const metadata: MediaProbeMetadata = {};
  const formatName = result.format?.format_name?.trim();
  if (formatName) metadata.format = formatName;
  const duration = finiteNumber(result.format?.duration);
  if (duration !== undefined) metadata.durationSeconds = duration;
  const sizeBytes = finiteNumber(result.format?.size);
  if (sizeBytes !== undefined) metadata.probeSizeBytes = Math.trunc(sizeBytes);
  if (stream?.codec_name) metadata.codec = stream.codec_name;
  if (stream?.width !== undefined && Number.isInteger(stream.width)) metadata.width = stream.width;
  if (stream?.height !== undefined && Number.isInteger(stream.height))
    metadata.height = stream.height;
  const frameRate = parseFrameRate(stream?.r_frame_rate);
  if (frameRate !== undefined) metadata.frameRate = frameRate;
  if (stream?.channels !== undefined && Number.isInteger(stream.channels))
    metadata.channels = stream.channels;
  const sampleRate = finiteNumber(stream?.sample_rate);
  if (sampleRate !== undefined) metadata.sampleRate = Math.trunc(sampleRate);
  return metadata;
}

function execMediaProcess(
  binary: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxBuffer: number,
  failureMessage: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let closed = false;
    const child = execFile(
      binary,
      args,
      {
        timeout: timeoutMs,
        maxBuffer,
        encoding: 'buffer',
        windowsHide: true,
        signal,
      },
      (error, stdout) => {
        if (error) {
          // Abort and buffer errors can invoke the callback before the child closes.
          const fail = () => reject(signal?.aborted ? signal.reason : new Error(failureMessage));
          if (closed) fail();
          else child.once('close', fail);
          return;
        }
        resolve(Buffer.from(stdout));
      },
    );
    child.prependOnceListener('close', () => {
      closed = true;
    });
  });
}

const defaultFfprobeRunner: MediaRunner<string> = async (binary, args, timeoutMs, signal) => {
  const stdout = await execMediaProcess(
    binary,
    args,
    timeoutMs,
    signal,
    2 * 1024 * 1024,
    'media metadata probe failed or timed out',
  );
  return stdout.toString();
};

const defaultFfmpegRunner: MediaRunner<Buffer> = (binary, args, timeoutMs, signal) =>
  execMediaProcess(
    binary,
    args,
    timeoutMs,
    signal,
    20 * 1024 * 1024,
    'media derivative generation failed or timed out',
  );

/** 校验子进程超时，单位毫秒；禁止零值、非整数和溢出使超时保护失效。 */
function validateTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error('media timeout must be a positive integer within timer range');
  }
  return value;
}

function finiteNumber(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0)
    return undefined;
  const rate = numerator / denominator;
  return Number.isFinite(rate) && rate > 0 ? Number(rate.toFixed(6)) : undefined;
}

function extensionForMime(mimeType: string, mediaType: MediaType): string {
  const subtype = mimeType.split('/')[1]?.split(';')[0]?.trim().toLowerCase();
  if (subtype && /^[a-z0-9.+-]+$/.test(subtype)) return `.${subtype.replace(/^x-/, '')}`;
  return mediaType === 'video' ? '.mp4' : mediaType === 'audio' ? '.audio' : '.bin';
}

export { normalizeFfprobeOutput };
