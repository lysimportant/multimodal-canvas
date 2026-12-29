import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  createCredentialEncryptionKeyringFromEnvironment,
  normalizeProviderAssetEndpoint,
  type CredentialEncryptionKeyring,
} from '@multimodal-canvas/credential-crypto';
import {
  parseVideoPresignExpiry,
  parseVideoExpiration,
  videoPreviewLimits,
} from '@multimodal-canvas/domain';

const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TICKET_BYTES = 16 * 1024;
const MAX_TICKETS = 16_384;
const NO_TICKET_EXPIRY_MTIME = 1000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PENDING_BYTES = 2 * MAX_FILE_BYTES;
const MAX_PENDING_WRITES = 128;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const CACHE_FILE = /^[0-9a-f]{64}\.(?:media|cdn)(?:\.[0-9a-f-]{36}\.tmp)?$/;
const TICKET_FILE = /^[0-9a-f]{64}\.cdn$/;
const TEMP_TICKET_FILE = /^[0-9a-f]{64}\.cdn\.[0-9a-f-]{36}\.tmp$/;
const EXPIRY_KEYS = new Set(['expires', 'expire', 'expiry', 'expiration', 'expiresat', 'exp']);
const SITE_URL_ENV_KEYS = ['CANVAS_WEB_URL', 'NEW_API_ISSUER', 'NEW_API_INTERNAL_BASE_URL'];
const STORAGE_URL_ENV_KEYS = ['S3_ENDPOINT', 'S3_PROVIDER_ENDPOINT', 'OSS_CN_S3_ENDPOINT'];
const OSS_MIRROR_HOSTS = [
  's3.oss-cn-hongkong.aliyuncs.com',
  's3.oss-cn-hongkong-internal.aliyuncs.com',
  's3.oss-cn-hangzhou.aliyuncs.com',
];

export type ResultMediaCacheInput = { key: string } & (
  { content: Buffer } | { filePath: string; sizeBytes: number }
);

type CdnCandidate = { url: string; createdAt: number; expiresAt: number | null };
export type RunVideoPreviewIdentity = { runId: string; attempt: number; archiveId: string };

type CacheWrite = {
  name: string;
  sizeBytes: number;
  mtime: number;
  ticket?: { expiresAt: number | null };
  write: (filePath: string) => Promise<void>;
  done: () => void;
};

export class ResultMediaCache {
  private readonly queue: CacheWrite[] = [];
  private readonly keyring?: Pick<CredentialEncryptionKeyring, 'encrypt'>;
  private readonly cdnHosts?: Set<string>;
  private readonly excludedHosts: Set<string>;
  private readonly storageHosts: readonly string[];
  private readonly maxBytes: number;
  private readonly ticketDirectory: string;
  private readonly maxTickets: number;
  private ticketIndex?: Map<string, number | null>;
  private nextTicketExpiry = Infinity;
  private running = false;
  private pendingBytes = 0;
  private sweepPending = false;
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly root: string,
    options: {
      keyring?: Pick<CredentialEncryptionKeyring, 'encrypt'>;
      cdnHosts?: string;
      excludedUrls?: readonly (string | undefined)[];
      storageUrls?: readonly (string | undefined)[];
      maxBytes?: number;
      maxTickets?: number;
    } = {},
  ) {
    const cdnHosts = options.cdnHosts?.trim().toLowerCase() ?? '';
    this.keyring = options.keyring;
    this.cdnHosts = cdnHosts
      ? new Set(cdnHosts.split(',').map(normalizeHostname).filter(Boolean))
      : undefined;
    this.excludedHosts = new Set(readHosts(options.excludedUrls ?? []));
    this.storageHosts = [...readHosts(options.storageUrls ?? []), ...OSS_MIRROR_HOSTS];
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.ticketDirectory = join(root, 'tickets');
    this.maxTickets = options.maxTickets ?? MAX_TICKETS;
  }

  /** 单 Worker 写入，API 只读。同一进程内串行淘汰和原子发布，优先处理小文件。 */
  startMaintenance(): void {
    this.sweepPending = true;
    this.schedule();
    this.sweepTimer = setInterval(() => {
      this.sweepPending = true;
      this.schedule();
    }, SWEEP_INTERVAL_MS).unref();
  }

  stopMaintenance(): void {
    clearInterval(this.sweepTimer);
  }

  writeMedia(input: ResultMediaCacheInput): Promise<void> {
    const sizeBytes = 'content' in input ? input.content.byteLength : input.sizeBytes;
    return this.enqueue({
      name: cacheName(input.key, 'media'),
      sizeBytes,
      mtime: Date.now(),
      write: async (target) => {
        if ('content' in input) {
          await writeFile(target, input.content, { flag: 'wx', mode: 0o600 });
        } else {
          await copyFile(input.filePath, target, constants.COPYFILE_EXCL);
          await chmod(target, 0o600);
        }
      },
    });
  }

  /** 只接收归档器已经通过公网校验、原地址下载成功且没有附加请求头的地址。 */
  cdnCandidate(
    downloadedUrl: URL,
    purpose: 'asset' | 'preview' = 'asset',
  ): CdnCandidate | undefined {
    const url = downloadedUrl.toString();
    if (!this.keyring || this.cdnHosts?.has('off') || url.includes('#')) return undefined;
    const hostname = normalizeHostname(downloadedUrl.hostname);
    if (
      this.excludedHosts.has(hostname) ||
      this.storageHosts.some((host) => hostname === host || hostname.endsWith(`.${host}`)) ||
      (this.cdnHosts && !this.cdnHosts.has(hostname))
    ) {
      return undefined;
    }
    const endpoint = new URL(downloadedUrl);
    endpoint.search = '';
    try {
      normalizeProviderAssetEndpoint(endpoint.toString());
      if (
        /(?:^|\/)(?:auth|authorization|credentials?|signature|tokens?)(?:\/|[;=:]|$)/i.test(
          decodeURIComponent(endpoint.pathname),
        )
      )
        return undefined;
    } catch {
      return undefined;
    }
    const createdAt = Date.now();
    if (purpose === 'preview') {
      const limits = videoPreviewLimits(downloadedUrl, createdAt);
      if (!limits) return;
      return { url, createdAt, expiresAt: Math.min(createdAt + limits.ttl, limits.expiresAt) };
    }
    if (downloadedUrl.searchParams.has('X-Amz-Algorithm')) {
      const expiresAt = parseVideoPresignExpiry(downloadedUrl, createdAt);
      return expiresAt === undefined ? undefined : { url, createdAt, expiresAt };
    }
    let providerExpiresAt = Infinity;
    let hasSignature = false;
    const seen = new Set<string>();
    for (const [rawName, value] of downloadedUrl.searchParams) {
      const name = rawName.toLowerCase();
      if (seen.has(name)) return undefined;
      seen.add(name);
      if (EXPIRY_KEYS.has(name)) {
        const expiry = parseVideoExpiration(value);
        if (expiry === undefined || expiry <= createdAt) return undefined;
        providerExpiresAt = Math.min(providerExpiresAt, expiry);
      } else if (
        (name === 'sign' || name === 'signature') &&
        this.cdnHosts?.has(hostname) &&
        !hasSignature &&
        /^[A-Za-z0-9._~+/=-]{1,512}$/.test(value)
      ) {
        hasSignature = true;
      } else {
        return undefined;
      }
    }
    if (hasSignature && !Number.isFinite(providerExpiresAt)) return undefined;
    const expiresAt = Number.isFinite(providerExpiresAt)
      ? providerExpiresAt
      : this.cdnHosts?.has(hostname) && !url.includes('?')
        ? null
        : createdAt + TTL_MS;
    return { url, createdAt, expiresAt };
  }

  writeCdnTicket(assetId: string, sha256: string, candidate: CdnCandidate): Promise<void> {
    return this.writeTicket(
      assetId,
      { purpose: 'canvas-video-cdn-v2', assetId, version: 1, sha256, ...candidate },
      candidate.expiresAt,
    );
  }

  /** The temporary grant authenticates an in-progress transfer, not an archived digest. */
  writeRunVideoPreview(identity: RunVideoPreviewIdentity, candidate: CdnCandidate): Promise<void> {
    const { expiresAt } = candidate;
    if (expiresAt === null) return Promise.resolve();
    return this.writeTicket(
      JSON.stringify(['run-video-preview', identity.runId, identity.attempt, identity.archiveId]),
      { purpose: 'canvas-run-video-preview-v1', ...identity, ...candidate, expiresAt },
      expiresAt,
    );
  }

  private writeTicket(key: string, payload: object, expiresAt: number | null): Promise<void> {
    if (!this.keyring || isExpired(expiresAt)) return Promise.resolve();
    try {
      const encrypted = this.keyring.encrypt(JSON.stringify(payload));
      const sizeBytes = Buffer.byteLength(encrypted);
      if (sizeBytes > MAX_TICKET_BYTES) return Promise.resolve();
      return this.enqueue({
        name: cacheName(key, 'cdn'),
        sizeBytes,
        // The ticket directory uses mtime for cleanup. The reader authenticates the expiry in the ciphertext.
        mtime: expiresAt ?? NO_TICKET_EXPIRY_MTIME,
        ticket: { expiresAt },
        write: (target) => writeFile(target, encrypted, { flag: 'wx', mode: 0o600 }),
      });
    } catch {
      return Promise.resolve();
    }
  }

  private enqueue(write: Omit<CacheWrite, 'done'>): Promise<void> {
    if (
      !Number.isSafeInteger(write.sizeBytes) ||
      write.sizeBytes <= 0 ||
      write.sizeBytes > (write.ticket ? MAX_TICKET_BYTES : Math.min(MAX_FILE_BYTES, this.maxBytes))
    )
      return Promise.resolve();
    while (
      this.queue.length >= MAX_PENDING_WRITES ||
      this.pendingBytes + write.sizeBytes > MAX_PENDING_BYTES
    ) {
      const largest = this.queue.at(-1);
      if (!largest || largest.sizeBytes <= write.sizeBytes) return Promise.resolve();
      this.queue.pop();
      this.pendingBytes -= largest.sizeBytes;
      largest.done();
    }
    return new Promise((done) => {
      this.pendingBytes += write.sizeBytes;
      this.queue.push({ ...write, done });
      this.queue.sort((left, right) => left.sizeBytes - right.sizeBytes);
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.running) return;
    this.running = true;
    setImmediate(() => void this.drain());
  }

  private async drain(): Promise<void> {
    if (this.sweepPending) {
      this.sweepPending = false;
      await this.sweep(0).catch(() => false);
      await this.sweepTickets().catch(() => undefined);
    }
    for (let write = this.queue.shift(); write; write = this.queue.shift()) {
      await this.publish(write).catch(() => undefined);
      this.pendingBytes -= write.sizeBytes;
      write.done();
    }
    this.running = false;
    if (this.sweepPending) this.schedule();
  }

  private async publish(write: CacheWrite): Promise<void> {
    if (write.ticket) {
      await this.publishTicket(write, write.ticket.expiresAt);
      return;
    }
    if (isExpired(write.mtime + TTL_MS)) return;
    if (!(await this.sweep(write.sizeBytes))) return;
    await this.publishFile(this.root, write, write.mtime + TTL_MS);
  }

  private async publishFile(
    directory: string,
    write: CacheWrite,
    expiresAt: number | null,
  ): Promise<boolean> {
    const target = join(directory, write.name);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await write.write(temporary);
      if ((await lstat(temporary)).size !== write.sizeBytes) return false;
      const timestamp = new Date(write.mtime);
      await utimes(temporary, timestamp, timestamp);
      if (isExpired(expiresAt)) return false;
      await rename(temporary, target);
      return true;
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  private async publishTicket(write: CacheWrite, expiresAt: number | null): Promise<void> {
    if (isExpired(expiresAt) || this.maxTickets <= 0) return;
    if (!(await this.ensureTicketDirectory())) return;
    const tickets = await this.loadTicketIndex();
    if (!tickets.has(write.name) && tickets.size >= this.maxTickets) {
      await this.removeExpiredTickets(tickets);
      while (tickets.size >= this.maxTickets) {
        const oldest = tickets.keys().next().value;
        if (oldest === undefined) return;
        await this.removeTicket(tickets, oldest);
      }
    }
    if (await this.publishFile(this.ticketDirectory, write, expiresAt)) {
      tickets.delete(write.name);
      tickets.set(write.name, expiresAt);
      if (expiresAt !== null) this.nextTicketExpiry = Math.min(this.nextTicketExpiry, expiresAt);
    }
  }

  private async ensureTicketDirectory(): Promise<boolean> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.root)).isDirectory()) return false;
    await mkdir(this.ticketDirectory, { recursive: true, mode: 0o700 });
    return (await lstat(this.ticketDirectory)).isDirectory();
  }

  private async loadTicketIndex(): Promise<Map<string, number | null>> {
    if (this.ticketIndex) return this.ticketIndex;
    const entries = await readdir(this.ticketDirectory, { withFileTypes: true });
    const tickets = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = join(this.ticketDirectory, entry.name);
      if (TEMP_TICKET_FILE.test(entry.name)) {
        await unlink(file).catch(() => undefined);
      } else if (TICKET_FILE.test(entry.name)) {
        const info = await lstat(file).catch(() => undefined);
        if (!info?.isFile()) continue;
        if (info.size === 0 || info.size > MAX_TICKET_BYTES) {
          await unlink(file);
          continue;
        }
        const expiresAt = info.mtimeMs === NO_TICKET_EXPIRY_MTIME ? null : info.mtimeMs;
        tickets.push({ name: entry.name, createdAt: info.birthtimeMs, expiresAt });
      }
    }
    tickets.sort((left, right) => left.createdAt - right.createdAt);
    const index = new Map(tickets.map(({ name, expiresAt }) => [name, expiresAt]));
    for (const expiry of index.values()) {
      if (expiry !== null) this.nextTicketExpiry = Math.min(this.nextTicketExpiry, expiry);
    }
    await this.removeExpiredTickets(index);
    for (const name of index.keys()) {
      if (index.size <= this.maxTickets) break;
      await this.removeTicket(index, name);
    }
    this.ticketIndex = index;
    return index;
  }

  private async sweepTickets(): Promise<void> {
    const directory = await lstat(this.ticketDirectory).catch(() => undefined);
    if (!directory?.isDirectory() || !(await lstat(this.root)).isDirectory()) return;
    const tickets = await this.loadTicketIndex();
    await this.removeExpiredTickets(tickets);
  }

  private async removeExpiredTickets(tickets: Map<string, number | null>): Promise<void> {
    const now = Date.now();
    if (this.nextTicketExpiry > now) return;
    let nextExpiry = Infinity;
    for (const [name, expiresAt] of tickets) {
      if (expiresAt === null) continue;
      if (expiresAt <= now) await this.removeTicket(tickets, name);
      else nextExpiry = Math.min(nextExpiry, expiresAt);
    }
    this.nextTicketExpiry = nextExpiry;
  }

  private async removeTicket(tickets: Map<string, number | null>, name: string): Promise<void> {
    try {
      await unlink(join(this.ticketDirectory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    tickets.delete(name);
  }

  private async sweep(needed: number): Promise<boolean> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.root)).isDirectory()) return false;
    const now = Date.now();
    const entries = await readdir(this.root, { withFileTypes: true });
    const files = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !CACHE_FILE.test(entry.name)) continue;
      const file = join(this.root, entry.name);
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile()) continue;
      if (now - info.mtimeMs >= TTL_MS || info.size > MAX_FILE_BYTES) {
        await unlink(file);
        continue;
      }
      total += info.size;
      files.push({ file, size: info.size, mtimeMs: info.mtimeMs });
    }
    files.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const { file, size } of files) {
      if (total + needed <= this.maxBytes) break;
      await unlink(file);
      total -= size;
    }
    return total + needed <= this.maxBytes;
  }
}

export function createResultMediaCacheFromEnvironment(
  env: NodeJS.ProcessEnv,
): ResultMediaCache | undefined {
  const root = env.RESULT_MEDIA_CACHE_ROOT?.trim();
  if (!root || !isAbsolute(root)) return undefined;
  let keyring: CredentialEncryptionKeyring | undefined;
  if (env.RESULT_CDN_HOSTS?.trim().toLowerCase() !== 'off') {
    try {
      keyring = createCredentialEncryptionKeyringFromEnvironment(env);
    } catch {
      // A keyring mismatch may disable tickets without taking down primary media archiving.
    }
  }
  const cache = new ResultMediaCache(root, {
    keyring,
    cdnHosts: env.RESULT_CDN_HOSTS,
    excludedUrls: SITE_URL_ENV_KEYS.map((name) => env[name]),
    storageUrls: STORAGE_URL_ENV_KEYS.map((name) => env[name]),
  });
  cache.startMaintenance();
  return cache;
}

function cacheName(key: string, extension: 'media' | 'cdn'): string {
  return `${createHash('sha256').update(key).digest('hex')}.${extension}`;
}

function isExpired(expiresAt: number | null, now = Date.now()): boolean {
  return expiresAt !== null && expiresAt <= now;
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '');
}

function readHosts(values: readonly (string | undefined)[]): string[] {
  return values.flatMap((value) => {
    if (!value) return [];
    try {
      return [normalizeHostname(new URL(value).hostname)];
    } catch {
      return [];
    }
  });
}
