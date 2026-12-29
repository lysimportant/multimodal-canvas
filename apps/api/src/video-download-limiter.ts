import { finished, PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PRIORITY_ACCOUNTS = 2;
const MAX_CHUNK_BYTES = 64 * 1024;
const START_BYTES = 4 * 1024;
const INTERVAL_MS = 100;

type PendingChunk = {
  bytes: number;
  first: boolean;
  grant: (bytes: number) => void;
};

type ActiveAccount = {
  streams: number;
  rate: number;
  credit: number;
  updatedAt: number;
  pending: Set<PendingChunk>;
  timer?: ReturnType<typeof setTimeout>;
};

export class VideoDownloadLimiter {
  // Map insertion order gives priority to the first two distinct active accounts.
  readonly #accounts = new Map<string, ActiveAccount>();

  constructor(
    private readonly options: {
      slowBytesPerSecond: number;
      slowPoolBytesPerSecond: number;
    },
  ) {
    for (const rate of [options.slowBytesPerSecond, options.slowPoolBytesPerSecond]) {
      if (!Number.isSafeInteger(rate) || rate <= 0) {
        throw new RangeError('Video download rates must be positive integers');
      }
    }
  }

  wrap(accountId: string, source: Readable): Readable {
    let active = this.#accounts.get(accountId);
    if (!active) {
      active = {
        streams: 0,
        rate: 0,
        credit: START_BYTES,
        updatedAt: performance.now(),
        pending: new Set(),
      };
      this.#accounts.set(accountId, active);
      this.#rebalance();
    }

    const account = active;
    account.streams++;
    const output = new PassThrough({ highWaterMark: MAX_CHUNK_BYTES });
    const abort = new AbortController();
    // Keep the slot while bytes are still buffered for the response reader.
    const cleanup = finished(output, { writable: false }, (error) => {
      cleanup();
      if (error) abort.abort(error);
      if (--account.streams === 0) {
        clearTimeout(account.timer);
        this.#accounts.delete(accountId);
        this.#rebalance();
      }
    });
    // pipeline forwards source errors to the output; abort also interrupts a waiting grant.
    void pipeline(source, (chunks) => this.#pace(account, chunks, abort.signal), output, {
      signal: abort.signal,
    }).catch(() => {});
    return output;
  }

  async *#pace(
    account: ActiveAccount,
    chunks: AsyncIterable<Buffer | Uint8Array | string>,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    let first = true;
    for await (const chunk of chunks) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < buffer.length) {
        const remaining = Math.min(MAX_CHUNK_BYTES, buffer.length - offset);
        const bytes = await this.#request(account, remaining, first, signal);
        yield buffer.subarray(offset, offset + bytes);
        offset += bytes;
        first = false;
      }
    }
  }

  #rebalance(): void {
    const slowCount = Math.max(1, this.#accounts.size - PRIORITY_ACCOUNTS);
    const slowRate = Math.min(
      this.options.slowBytesPerSecond,
      this.options.slowPoolBytesPerSecond / slowCount,
    );
    const now = performance.now();
    let position = 0;
    for (const account of this.#accounts.values()) {
      const nextRate = position++ < PRIORITY_ACCOUNTS ? Infinity : slowRate;
      if (account.rate !== nextRate) {
        this.#refill(account, now);
        account.rate = nextRate;
        account.credit = Math.min(account.credit, this.#creditLimit(nextRate));
        this.#drain(account);
      }
    }
  }

  #creditLimit(rate: number): number {
    // A small reserve absorbs timer jitter while bounding bursts after inactivity.
    return Math.max(1, (rate * INTERVAL_MS * 2) / 1000);
  }

  #refill(account: ActiveAccount, now: number): void {
    if (account.rate > 0 && Number.isFinite(account.rate)) {
      const earned = (account.rate * (now - account.updatedAt)) / 1000;
      account.credit = Math.min(this.#creditLimit(account.rate), account.credit + earned);
    }
    account.updatedAt = now;
  }

  #request(
    account: ActiveAccount,
    bytes: number,
    first: boolean,
    signal: AbortSignal,
  ): Promise<number> {
    signal.throwIfAborted();
    if (account.rate === Infinity) return Promise.resolve(bytes);

    return new Promise((resolve, reject) => {
      const cancel = () => {
        account.pending.delete(request);
        reject(signal.reason);
        this.#drain(account);
      };
      const request: PendingChunk = {
        bytes,
        first,
        grant: (granted) => {
          signal.removeEventListener('abort', cancel);
          resolve(granted);
        },
      };
      signal.addEventListener('abort', cancel, { once: true });
      account.pending.add(request);
      this.#drain(account);
    });
  }

  #drain(account: ActiveAccount): void {
    clearTimeout(account.timer);
    account.timer = undefined;
    if (!account.pending.size) return;

    this.#refill(account, performance.now());
    // Each stream has at most one waiting request and rejoins the back of the queue.
    for (const request of account.pending) {
      let grant = request.bytes;
      if (account.rate !== Infinity) {
        const chunk = Math.max(1, Math.floor((account.rate * INTERVAL_MS) / 1000));
        const target = Math.min(grant, chunk);
        const required = request.first ? 1 : target;
        if (account.credit < required) {
          const delay = Math.ceil(((required - account.credit) * 1000) / account.rate);
          account.timer = setTimeout(() => this.#drain(account), Math.min(delay, 2 ** 31 - 1));
          return;
        }
        grant = Math.min(target, Math.floor(account.credit));
        account.credit -= grant;
      }
      account.pending.delete(request);
      request.grant(grant);
    }
  }
}
