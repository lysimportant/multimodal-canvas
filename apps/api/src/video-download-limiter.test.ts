import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoDownloadLimiter } from './video-download-limiter';

const video = Buffer.from(Array.from({ length: 10_000 }, (_, index) => index % 251));

const makeLimiter = () =>
  new VideoDownloadLimiter({ slowBytesPerSecond: 1000, slowPoolBytesPerSecond: 1200 });

function observe(stream: Readable) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    bytes += chunk.length;
  });
  return {
    bytes: () => bytes,
    contents: () => Buffer.concat(chunks),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('VideoDownloadLimiter', () => {
  it('lets two accounts send immediately and shares the slow pool across accounts and their streams', async () => {
    const limiter = makeLimiter();
    const a = new PassThrough();
    const b = new PassThrough();
    const fastA = observe(limiter.wrap('a', a));
    const fastB = observe(limiter.wrap('b', b));
    a.write(video);
    b.write(video);

    const c1 = limiter.wrap('c', Readable.from([video]));
    const c2 = limiter.wrap('c', Readable.from([video]));
    const d = limiter.wrap('d', Readable.from([video]));
    const slowC1 = observe(c1);
    const slowC2 = observe(c2);
    const slowD = observe(d);
    await vi.advanceTimersByTimeAsync(0);

    expect(fastA.contents()).toEqual(video);
    expect(fastB.contents()).toEqual(video);
    expect(slowC1.bytes()).toBeGreaterThan(0);
    expect(slowC2.bytes()).toBeGreaterThan(0);
    expect(slowD.bytes()).toBeGreaterThan(0);
    expect(slowD.bytes()).toBeLessThan(video.length);

    await vi.advanceTimersByTimeAsync(1000);
    const cBytes = slowC1.bytes() + slowC2.bytes();
    expect(cBytes).toBeGreaterThanOrEqual(600);
    expect(cBytes).toBeLessThanOrEqual(720);
    expect(slowD.bytes()).toBeGreaterThanOrEqual(600);
    expect(slowD.bytes()).toBeLessThanOrEqual(720);
    expect(Math.abs(slowC1.bytes() - slowC2.bytes())).toBeLessThanOrEqual(60);

    c1.destroy();
    c2.destroy();
    d.destroy();
    a.end();
    b.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('promotes only after an account ends its last stream and raises the remaining slow rate', async () => {
    const limiter = makeLimiter();
    const a1 = new PassThrough();
    const a2 = new PassThrough();
    const b = new PassThrough();
    const fastA1 = limiter.wrap('a', a1).resume();
    const fastA2 = limiter.wrap('a', a2).resume();
    limiter.wrap('b', b).resume();
    const cSource = new PassThrough();
    const c = limiter.wrap('c', cSource);
    const d = limiter.wrap('d', Readable.from([video]));
    const slowC = observe(c);
    const slowD = observe(d);
    cSource.write(video.subarray(0, 4000));
    cSource.write(video.subarray(4000));

    const firstEnded = once(fastA1, 'end');
    a1.end();
    await firstEnded;
    await vi.advanceTimersByTimeAsync(1000);
    expect(slowC.bytes()).toBeLessThan(video.length);

    const lastEnded = once(fastA2, 'end');
    const previouslySent = slowD.bytes();
    a2.end();
    await lastEnded;
    await vi.advanceTimersByTimeAsync(0);
    expect(slowC.contents()).toEqual(video);

    await vi.advanceTimersByTimeAsync(1000);
    expect(slowD.bytes() - previouslySent).toBeGreaterThanOrEqual(900);
    expect(slowD.bytes() - previouslySent).toBeLessThanOrEqual(1100);

    const finalEnded = once(d, 'end');
    b.end();
    await finalEnded;
    expect(slowD.contents()).toEqual(video);
    expect(vi.getTimerCount()).toBe(0);
    cSource.end();
  });

  it('cancels the source and pending pacing work when a response closes', async () => {
    const limiter = makeLimiter();
    const a = limiter.wrap('a', new PassThrough()).resume();
    const b = limiter.wrap('b', new PassThrough()).resume();
    const source = new PassThrough();
    const response = limiter.wrap('c', source).resume();
    source.write(video);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    const closed = new Promise<void>((resolve) => source.once('close', resolve));
    response.destroy();
    await closed;
    expect(source.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    a.destroy();
    b.destroy();
  });

  it('cancels a priority source waiting for another chunk and releases its slot', async () => {
    const limiter = makeLimiter();
    const source = new PassThrough();
    const response = limiter.wrap('a', source).resume();
    const b = limiter.wrap('b', new PassThrough()).resume();
    const c = limiter.wrap('c', Readable.from([video]));
    const received = buffer(c);
    const firstChunk = once(response, 'data');
    source.write(video.subarray(0, 100));
    await firstChunk;

    const closed = new Promise<void>((resolve) => source.once('close', resolve));
    response.destroy();
    await closed;
    expect(source.destroyed).toBe(true);
    await expect(received).resolves.toEqual(video);
    expect(vi.getTimerCount()).toBe(0);

    b.destroy();
  });

  it('propagates source errors and releases priority for the next account', async () => {
    const limiter = makeLimiter();
    const source = new PassThrough();
    const a = limiter.wrap('a', source).resume();
    const b = limiter.wrap('b', new PassThrough()).resume();
    const c = limiter.wrap('c', Readable.from([video]));
    const received = buffer(c);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    const failure = new Error('fixture source error');
    const error = once(a, 'error');
    source.destroy(failure);
    await expect(error).resolves.toEqual([failure]);
    await expect(received).resolves.toEqual(video);
    expect(vi.getTimerCount()).toBe(0);

    b.destroy();
  });

  it('stops pulling the source when the downstream response is backpressured', async () => {
    const limiter = makeLimiter();
    const a = limiter.wrap('a', new PassThrough()).resume();
    const b = limiter.wrap('b', new PassThrough()).resume();
    const chunk = Buffer.alloc(16 * 1024);
    let produced = 0;
    const source = new Readable({
      highWaterMark: chunk.length,
      read() {
        produced += chunk.length;
        this.push(chunk);
      },
    });
    const c = limiter.wrap('c', source);
    await vi.advanceTimersByTimeAsync(200_000);

    expect(c.readableLength).toBeGreaterThanOrEqual(c.readableHighWaterMark);
    expect(produced).toBeLessThan(3 * c.readableHighWaterMark);
    const buffered = produced;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(produced).toBe(buffered);
    expect(vi.getTimerCount()).toBe(0);

    c.destroy();
    a.destroy();
    b.destroy();
  });
});
