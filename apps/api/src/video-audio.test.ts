import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideoAudioExtractor, VideoAudioError } from './video-audio';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const videoBytes = Buffer.from('synthetic video');
const audioBytes = Buffer.from('synthetic MP3');
const mockSpawn = vi.mocked(spawn);

function fakeChild() {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const close = (code: number | null) => queueMicrotask(() => child.emit('close', code));
  const kill = vi.fn(() => {
    close(null);
    return true;
  });
  Object.assign(child, { stdout, stderr, kill });
  return { child: child as ReturnType<typeof spawn>, stdout, stderr, close, kill };
}

beforeEach(() => {
  mockSpawn.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('video audio extraction', () => {
  it('stages either source, restricts input and extracts only the first track as MP3', async () => {
    const directories: string[] = [];
    mockSpawn.mockImplementation((_binary, args, options) => {
      const fileOptions = options as { cwd: string; stdio: [number, string, string] };
      directories.push(fileOptions.cwd);
      expect(readFileSync(fileOptions.stdio[0])).toEqual(videoBytes);
      expect(args).toEqual(
        expect.arrayContaining([
          'cache,pipe',
          'cache:pipe:0',
          'mov,matroska,webm,avi,mpegts',
          '0:V:0',
          '0:a:0',
          'libmp3lame',
          '-ac',
          '2',
          '192k',
          'mp3',
          'pipe:1',
        ]),
      );
      expect(args).not.toContain('-t');
      expect(args).not.toContain('-fs');
      const { child, stdout, close } = fakeChild();
      queueMicrotask(() => {
        stdout.write(audioBytes);
        close(0);
      });
      return child;
    });
    const extract = createVideoAudioExtractor('synthetic-ffmpeg');
    const { signal } = new AbortController();
    await expect(extract(videoBytes, signal)).resolves.toEqual(audioBytes);
    const open = vi.fn(async () => Readable.from([videoBytes]));
    await expect(extract({ sizeBytes: videoBytes.length, open }, signal)).resolves.toEqual(
      audioBytes,
    );
    expect(open).toHaveBeenCalledExactlyOnceWith();
    expect(directories).toHaveLength(2);
    for (const directory of directories) {
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('keeps source and FFmpeg scratch inside an isolated directory on the configured volume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'video-audio-root-test-'));
    const sibling = join(root, 'existing');
    try {
      await writeFile(sibling, 'unchanged');
      let directory!: string;
      const { child, stdout, close } = fakeChild();
      mockSpawn.mockImplementationOnce((_binary, _args, options) => {
        const fileOptions = options as { cwd: string; env: NodeJS.ProcessEnv };
        directory = fileOptions.cwd;
        expect(dirname(directory)).toBe(root);
        expect(fileOptions.env).toMatchObject({
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
        });
        expect(readFileSync(join(directory, 'source'))).toEqual(videoBytes);
        queueMicrotask(() => {
          stdout.write(audioBytes);
          close(0);
        });
        return child;
      });
      const extract = createVideoAudioExtractor('synthetic-ffmpeg', root);
      await expect(extract(videoBytes, new AbortController().signal)).resolves.toEqual(audioBytes);
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(sibling, 'utf8')).resolves.toBe('unchanged');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { diagnostics: "Stream map '0:a:0' matches no streams.", code: 'no_audio_track' },
    { diagnostics: "Stream map '0:V:0' matches no streams.", code: 'invalid_video' },
    {
      diagnostics:
        "Stream map '' matches no streams.\nFailed to set value '0:a:0' for option 'map'",
      code: 'no_audio_track',
    },
    {
      diagnostics:
        "Stream map '' matches no streams.\nFailed to set value '0:V:0' for option 'map'",
      code: 'invalid_video',
    },
    { diagnostics: "Failed to set value '0:a:0' for option 'map'", code: 'invalid_video' },
    { diagnostics: 'Untrusted filename in invalid stream', code: 'invalid_video' },
    { diagnostics: "Unknown encoder 'libmp3lame'", code: 'ffmpeg_unavailable' },
  ])(
    'maps tool failure to $code without returning partial audio or diagnostics',
    async ({ diagnostics, code }) => {
      const { child, stdout, stderr, close } = fakeChild();
      mockSpawn.mockImplementationOnce(() => {
        queueMicrotask(() => {
          stdout.write(audioBytes);
          stderr.write(diagnostics);
          close(1);
        });
        return child;
      });
      const result = createVideoAudioExtractor()(videoBytes, new AbortController().signal);
      await expect(result).rejects.toBeInstanceOf(VideoAudioError);
      await expect(result).rejects.toMatchObject({ code });
      await expect(result).rejects.not.toThrow(diagnostics);
    },
  );

  it('rejects a missing or changed stream and a declared oversized source before starting FFmpeg', async () => {
    const extract = createVideoAudioExtractor();
    const { signal } = new AbortController();
    await expect(
      extract({ sizeBytes: 1, open: async () => undefined }, signal),
    ).rejects.toMatchObject({ code: 'source_missing' });
    await expect(
      extract(
        { sizeBytes: videoBytes.length + 1, open: async () => Readable.from([videoBytes]) },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'invalid_video' });
    const open = vi.fn();
    await expect(extract({ sizeBytes: 512 * 1024 * 1024 + 1, open }, signal)).rejects.toMatchObject(
      { code: 'source_too_large' },
    );
    expect(open).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('kills a process that exceeds the output limit and rejects all of its output', async () => {
    const { child, stdout, kill } = fakeChild();
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        const chunk = Buffer.alloc(1024 * 1024);
        for (let index = 0; index < 65; index += 1) stdout.write(chunk);
      });
      return child;
    });
    await expect(
      createVideoAudioExtractor()(videoBytes, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'audio_too_large' });
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it('kills a cancelled job, rejects excess work and releases its slots', async () => {
    const first = fakeChild();
    const second = fakeChild();
    mockSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child);
    const extract = createVideoAudioExtractor();
    const controller = new AbortController();
    const a = extract(videoBytes, controller.signal);
    const b = extract(videoBytes, controller.signal);
    const stopped = [a, b].map((job) => expect(job).rejects.toMatchObject({ name: 'AbortError' }));
    await expect(extract(videoBytes, controller.signal)).rejects.toMatchObject({
      code: 'audio_busy',
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    controller.abort();
    await Promise.all(stopped);
    expect(first.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(second.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    const next = fakeChild();
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        next.child.emit('error', new Error('sensitive subprocess error'));
        next.close(1);
      });
      return next.child;
    });
    await expect(extract(videoBytes, new AbortController().signal)).rejects.toMatchObject({
      code: 'ffmpeg_unavailable',
    });
  });

  it('times out a stalled source and destroys the stream if it opens later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishOpen!: (stream: Readable) => void;
    const open = vi.fn(() => new Promise<Readable>((resolve) => (finishOpen = resolve)));
    const result = createVideoAudioExtractor()(
      { sizeBytes: videoBytes.length, open },
      new AbortController().signal,
    );
    const rejected = expect(result).rejects.toMatchObject({ code: 'audio_timeout' });
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;
    const stream = Readable.from([videoBytes]);
    finishOpen(stream);
    await vi.waitFor(() => expect(stream.destroyed).toBe(true));
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});
