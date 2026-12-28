import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AssetContentSource } from './assets';

const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_EXTRACTIONS = 2;
const EXTRACTION_TIMEOUT_MS = 120_000;

const errorMessages = {
  no_audio_track: 'The video has no audio track.',
  invalid_video: 'The video could not be read or decoded.',
  audio_too_large: 'The extracted audio exceeds 64 MiB.',
  ffmpeg_unavailable: 'The audio extraction tool is unavailable.',
  audio_timeout: 'Audio extraction timed out.',
  audio_busy: 'Audio extraction is busy. Please try again.',
  source_missing: 'The source video is unavailable.',
  source_too_large: 'The source video exceeds 512 MiB.',
};

export class VideoAudioError extends Error {
  constructor(readonly code: keyof typeof errorMessages) {
    super(errorMessages[code]);
    this.name = 'VideoAudioError';
  }
}

type AudioTrimRange = { startMs: number; endMs: number };

export type VideoAudioExtractor = (
  source: AssetContentSource | Buffer,
  signal: AbortSignal,
  range?: AudioTrimRange,
) => Promise<Buffer>;

let activeExtractions = 0;

/** Accept only content from the already-authorized asset version. The scratch root must exist. */
export function createVideoAudioExtractor(
  binary = process.env.FFMPEG_PATH ?? 'ffmpeg',
  scratchRoot = tmpdir(),
): VideoAudioExtractor {
  const command = /[\\/]/.test(binary) ? resolve(binary) : binary;
  const scratchPrefix = join(resolve(scratchRoot), 'multimodal-canvas-video-audio-');
  return async (source, signal, range) => {
    if (signal.aborted) throw new DOMException('Audio extraction was cancelled.', 'AbortError');
    const trim = range === undefined ? undefined : { ...range };
    if (
      trim &&
      (!Number.isSafeInteger(trim.startMs) ||
        !Number.isSafeInteger(trim.endMs) ||
        trim.startMs < 0 ||
        trim.startMs >= trim.endMs)
    ) {
      throw new VideoAudioError('invalid_video');
    }
    if (!command) throw new VideoAudioError('ffmpeg_unavailable');
    const sourceBytes = Buffer.isBuffer(source) ? source.byteLength : source.sizeBytes;
    if (sourceBytes > MAX_SOURCE_BYTES) throw new VideoAudioError('source_too_large');
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes <= 0) {
      throw new VideoAudioError('invalid_video');
    }
    if (activeExtractions >= MAX_CONCURRENT_EXTRACTIONS) throw new VideoAudioError('audio_busy');

    activeExtractions += 1;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), EXTRACTION_TIMEOUT_MS);
    timer.unref();
    const jobSignal = AbortSignal.any([signal, timeout.signal]);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(scratchPrefix);
      const sourcePath = join(directory, 'source');
      await stageSource(source, sourceBytes, sourcePath, jobSignal);
      const input = await open(sourcePath, 'r');
      try {
        jobSignal.throwIfAborted();
        const audio = await encodeAudio(command, input.fd, directory, jobSignal, trim);
        jobSignal.throwIfAborted();
        return audio;
      } finally {
        await input.close();
      }
    } catch (error) {
      if (signal.aborted) throw new DOMException('Audio extraction was cancelled.', 'AbortError');
      if (timeout.signal.aborted) throw new VideoAudioError('audio_timeout');
      if (error instanceof VideoAudioError) throw error;
      throw new VideoAudioError('invalid_video');
    } finally {
      clearTimeout(timer);
      try {
        if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        throw new VideoAudioError('invalid_video');
      } finally {
        activeExtractions -= 1;
      }
    }
  };
}

async function stageSource(
  source: AssetContentSource | Buffer,
  expectedBytes: number,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const options = { flags: 'wx', mode: 0o600 };
  if (Buffer.isBuffer(source)) {
    await writeFile(path, source, { flag: options.flags, mode: options.mode, signal });
    return;
  }

  const stream = await new Promise<Awaited<ReturnType<AssetContentSource['open']>>>(
    (resolveStream, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      void Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return source.open();
        })
        .then(
          (value) => {
            signal.removeEventListener('abort', cancel);
            if (signal.aborted) value?.destroy();
            else resolveStream(value);
          },
          () => {
            signal.removeEventListener('abort', cancel);
            reject(new VideoAudioError('source_missing'));
          },
        );
    },
  );
  if (!stream) throw new VideoAudioError('source_missing');

  let copiedBytes = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      copiedBytes += chunk.byteLength;
      if (copiedBytes > MAX_SOURCE_BYTES) callback(new VideoAudioError('source_too_large'));
      else if (copiedBytes > expectedBytes) callback(new VideoAudioError('invalid_video'));
      else callback(null, chunk);
    },
  });
  await pipeline(stream, limit, createWriteStream(path, options), { signal });
  if (copiedBytes !== expectedBytes) throw new VideoAudioError('invalid_video');
}

function encodeAudio(
  binary: string,
  inputFd: number,
  directory: string,
  signal: AbortSignal,
  trim: AudioTrimRange | undefined,
): Promise<Buffer> {
  return new Promise((resolveAudio, reject) => {
    const child = spawn(
      binary,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-xerror',
        '-abort_on',
        'empty_output_stream',
        // The only source is the inherited descriptor. The cache adds seeking for MP4
        // with a trailing moov atom without granting the demuxer access to file: URLs.
        '-protocol_whitelist',
        'cache,pipe',
        '-format_whitelist',
        trim ? 'mp3,wav,flac,ogg,aac,mov,matroska,webm' : 'mov,matroska,webm,avi,mpegts',
        '-read_ahead_limit',
        '-1',
        '-threads',
        '1',
        '-i',
        'cache:pipe:0',
        ...(trim
          ? ['-ss', `${trim.startMs}ms`, '-t', `${trim.endMs - trim.startMs}ms`]
          : // Require a video stream other than attached art. The null muxer writes nothing.
            ['-map', '0:V:0', '-c:v', 'copy', '-f', 'null', 'pipe:2']),
        '-map',
        '0:a:0',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-c:a',
        'libmp3lame',
        '-ac',
        '2',
        '-b:a',
        '192k',
        '-f',
        'mp3',
        'pipe:1',
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
        },
        stdio: [inputFd, 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const output: Buffer[] = [];
    let outputBytes = 0;
    let diagnostics = '';
    let tooLarge = false;
    let unavailable = false;
    const terminate = () => child.kill('SIGKILL');
    child.stdout?.on('data', (chunk: Buffer) => {
      if (tooLarge || signal.aborted) return;
      if (outputBytes + chunk.byteLength > MAX_AUDIO_BYTES) {
        tooLarge = true;
        output.length = 0;
        terminate();
        return;
      }
      outputBytes += chunk.byteLength;
      output.push(chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics = (diagnostics + chunk).slice(-16_384);
    });
    child.on('error', () => {
      unavailable = true;
    });
    // Wait for stdio to close before dropping the temporary files or admitting another job.
    child.once('close', (exitCode) => {
      signal.removeEventListener('abort', terminate);
      // Some FFmpeg versions leave the selector out of the first diagnostic.
      const missingStream =
        diagnostics.match(/Stream map ['"](0:[aV]:0)['"] matches no streams/i)?.[1] ??
        (/Stream map (?:''|"") matches no streams/i.test(diagnostics)
          ? diagnostics.match(/Failed to set value ['"](0:[aV]:0)['"] for option ['"]map['"]/i)?.[1]
          : undefined);
      if (signal.aborted) reject(signal.reason);
      else if (tooLarge) reject(new VideoAudioError('audio_too_large'));
      else if (unavailable || /Unknown encoder ['"]libmp3lame['"]/i.test(diagnostics)) {
        reject(new VideoAudioError('ffmpeg_unavailable'));
      } else if (!trim && exitCode !== 0 && missingStream === '0:a:0') {
        reject(new VideoAudioError('no_audio_track'));
      } else if (exitCode !== 0 || outputBytes === 0) {
        reject(new VideoAudioError('invalid_video'));
      } else resolveAudio(Buffer.concat(output, outputBytes));
    });
    signal.addEventListener('abort', terminate, { once: true });
    if (signal.aborted) terminate();
  });
}
