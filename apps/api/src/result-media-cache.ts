import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import {
  normalizeProviderAssetEndpoint,
  type CredentialEncryptionKeyring,
} from '@multimodal-canvas/credential-crypto';
import {
  parseVideoPresignExpiry,
  parseVideoExpiration,
  videoPreviewLimits,
} from '@multimodal-canvas/domain';
import { z } from 'zod';
import type { AssetContentSource } from './assets';

const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_TICKET_BYTES = 16 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const expirationKeys = new Set(['expires', 'expire', 'expiry', 'expiration', 'expiresat', 'exp']);
const signatureKeys = new Set(['sign', 'signature']);
const credentialPath =
  /(?:^|\/)(?:auth|authorization|credentials?|signature|tokens?)(?:[\/=;:]|$)/i;
const siteEndpoints = ['CANVAS_WEB_URL', 'NEW_API_ISSUER', 'NEW_API_INTERNAL_BASE_URL'];
const storageEndpoints = ['S3_ENDPOINT', 'S3_PROVIDER_ENDPOINT', 'OSS_CN_S3_ENDPOINT'];
const mirrorHosts = [
  's3.oss-cn-hongkong.aliyuncs.com',
  's3.oss-cn-hongkong-internal.aliyuncs.com',
  's3.oss-cn-hangzhou.aliyuncs.com',
];

const ticketFields = z.object({
  assetId: z.string(),
  version: z.literal(1),
  sha256: z.string().regex(digestPattern),
  url: z.string(),
  createdAt: z.number().int().safe().positive(),
});
const ticketExpiry = z.number().int().safe().positive();
const runVideoPreviewSchema = z
  .object({
    purpose: z.literal('canvas-run-video-preview-v1'),
    runId: z.string(),
    attempt: z.number().int().safe().positive(),
    archiveId: z.string().uuid(),
    url: z.string(),
    createdAt: ticketExpiry,
    expiresAt: ticketExpiry,
  })
  .strict();
const ticketSchemas = {
  v1: ticketFields
    .extend({ purpose: z.literal('canvas-video-cdn-v1'), expiresAt: ticketExpiry })
    .strict(),
  v2: ticketFields
    .extend({ purpose: z.literal('canvas-video-cdn-v2'), expiresAt: ticketExpiry.nullable() })
    .strict(),
};
type TicketFormat = keyof typeof ticketSchemas;

type CdnOptions = {
  keyring: CredentialEncryptionKeyring;
  environment: Readonly<Record<string, string | undefined>>;
};

/** Read the Worker's transient files after the caller has authorized the asset and version. */
export class ResultMediaCache {
  private readonly root: string;
  private readonly allowedHosts: ReadonlySet<string> | undefined;
  private readonly reservedHosts: ReadonlySet<string>;
  private readonly storageHosts: readonly string[];

  constructor(
    root: string,
    private readonly cdn?: CdnOptions,
  ) {
    this.root = resolve(root);
    const hosts = cdn?.environment.RESULT_CDN_HOSTS?.trim();
    this.allowedHosts = hosts
      ? new Set(
          hosts
            .split(',')
            .map((host) => normalizeHost(host.trim()))
            .filter(Boolean),
        )
      : undefined;
    this.reservedHosts = new Set(readHosts(siteEndpoints, cdn?.environment));
    this.storageHosts = [...mirrorHosts, ...readHosts(storageEndpoints, cdn?.environment)];
  }

  async contentSource(key: string, expectedSize: number): Promise<AssetContentSource | undefined> {
    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) return undefined;
    const path = this.entryPath(key, 'media');
    if (!(await matchingFile(path, expectedSize))) return undefined;
    return {
      sizeBytes: expectedSize,
      open: async (range) => {
        const handle = await openMatchingFile(path, expectedSize);
        if (!handle) return undefined;
        return handle.createReadStream(range ? { start: range.start, end: range.end } : {});
      },
    };
  }

  async derivative(key: string, size: number, sha256: string): Promise<Buffer | undefined> {
    if (!Number.isSafeInteger(size) || size <= 0 || !digestPattern.test(sha256)) return undefined;
    const handle = await openMatchingFile(this.entryPath(key, 'media'), size);
    if (!handle) return undefined;
    try {
      const content = await handle.readFile();
      return content.byteLength === size &&
        createHash('sha256').update(content).digest('hex') === sha256
        ? content
        : undefined;
    } catch {
      return undefined;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async upstreamVideo(
    assetId: string,
    readVersionDigest: () => Promise<string | undefined>,
  ): Promise<{ url: string; expiresAt: number } | undefined> {
    const keyring = this.cdn?.keyring;
    if (!keyring || this.allowedHosts?.has('off')) return undefined;
    let digest: Promise<string | undefined> | undefined;
    const readDigest = () => (digest ??= readVersionDigest());
    return (
      (await this.readVideoTicket(assetId, 'v2', keyring, readDigest)) ??
      this.readVideoTicket(assetId, 'v1', keyring, readDigest)
    );
  }

  async runVideoPreview(
    runId: string,
    attempt: number,
    archiveId: string,
  ): Promise<{ url: string; expiresAt: number } | undefined> {
    const keyring = this.cdn?.keyring;
    if (!keyring || this.allowedHosts?.has('off')) return undefined;
    const key = JSON.stringify(['run-video-preview', runId, attempt, archiveId]);
    try {
      const ticket = runVideoPreviewSchema.parse(
        await this.readEncryptedTicket(key, resolve(this.root, 'tickets'), keyring),
      );
      const now = Date.now();
      if (
        ticket.runId !== runId ||
        ticket.attempt !== attempt ||
        ticket.archiveId !== archiveId ||
        ticket.createdAt > now ||
        ticket.expiresAt <= now
      ) {
        return undefined;
      }
      const checkedUrl = this.checkUpstreamUrl(ticket.url, ticket.createdAt, 'preview');
      if (!checkedUrl?.ttl || ticket.expiresAt > ticket.createdAt + checkedUrl.ttl)
        return undefined;
      const expiresAt = Math.min(ticket.expiresAt, checkedUrl.expiresAt);
      return expiresAt > now ? { url: ticket.url, expiresAt } : undefined;
    } catch {
      return undefined;
    }
  }

  private async readVideoTicket(
    assetId: string,
    format: TicketFormat,
    keyring: CredentialEncryptionKeyring,
    readVersionDigest: () => Promise<string | undefined>,
  ): Promise<{ url: string; expiresAt: number } | undefined> {
    const directory = format === 'v2' ? resolve(this.root, 'tickets') : this.root;
    try {
      const ticket = ticketSchemas[format].parse(
        await this.readEncryptedTicket(assetId, directory, keyring),
      );
      const now = Date.now();
      if (ticket.assetId !== assetId || ticket.createdAt > now) return undefined;
      const url = this.checkUpstreamUrl(ticket.url, ticket.createdAt, format);
      if (!url) return undefined;
      const expiresAt = ticket.expiresAt ?? Infinity;
      const fallbackExpiry = ticket.createdAt + CACHE_TTL_MS;
      if (ticket.expiresAt === null) {
        if (!url.permanent) return undefined;
      } else if (
        expiresAt <= ticket.createdAt ||
        ((format === 'v1' || !Number.isFinite(url.expiresAt)) && expiresAt > fallbackExpiry)
      ) {
        return undefined;
      }
      const validUntil = Math.min(expiresAt, url.expiresAt);
      if (validUntil <= now || ticket.sha256 !== (await readVersionDigest())) {
        return undefined;
      }
      return { url: ticket.url, expiresAt: validUntil };
    } catch {
      return undefined;
    }
  }

  private async readEncryptedTicket(
    key: string,
    directory: string,
    keyring: CredentialEncryptionKeyring,
  ): Promise<unknown> {
    const handle = await openTicketFile(this.root, directory, this.entryName(key, 'cdn'));
    if (!handle) return undefined;
    try {
      // Read at most one ticket even if the publisher replaces the entry during this request.
      const content = Buffer.alloc(MAX_TICKET_BYTES + 1);
      const { bytesRead } = await handle.read(content);
      if (bytesRead === 0 || bytesRead > MAX_TICKET_BYTES) return undefined;
      const { plaintext } = keyring.decrypt(content.toString('utf8', 0, bytesRead));
      return JSON.parse(plaintext);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private entryPath(key: string, kind: 'media' | 'cdn'): string {
    return resolve(this.root, this.entryName(key, kind));
  }

  private entryName(key: string, kind: 'media' | 'cdn'): string {
    const hash = createHash('sha256').update(key).digest('hex');
    return `${hash}.${kind}`;
  }

  private checkUpstreamUrl(
    raw: string,
    createdAt: number,
    format: TicketFormat | 'preview',
  ): { expiresAt: number; permanent: boolean; ttl?: number } | undefined {
    const authority = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(raw)?.[1];
    if (!authority || authority.includes('@') || /[\s\\#]/.test(raw)) return undefined;
    const url = new URL(raw);
    // Worker validates DNS and TLS for the actual download. The API performs no network request.
    normalizeProviderAssetEndpoint(url.origin);
    const host = normalizeHost(url.hostname);
    const listedHost = this.allowedHosts?.has(host) === true;
    if (
      this.reservedHosts.has(host) ||
      this.storageHosts.some(
        (storageHost) => host === storageHost || host.endsWith(`.${storageHost}`),
      ) ||
      (this.allowedHosts && !listedHost) ||
      credentialPath.test(decodeURIComponent(url.pathname))
    ) {
      return undefined;
    }
    if (format === 'preview') {
      const limits = videoPreviewLimits(url, createdAt);
      return limits && { ...limits, permanent: false };
    }
    if (url.searchParams.has('X-Amz-Algorithm')) {
      if (format !== 'v2') return undefined;
      const expiresAt = parseVideoPresignExpiry(url, createdAt);
      return expiresAt === undefined ? undefined : { expiresAt, permanent: false };
    }
    let expiration = Infinity;
    let latestExpiration = -Infinity;
    let hasSignature = false;
    const seen = new Set<string>();
    for (const [rawKey, value] of url.searchParams) {
      const key = rawKey.toLowerCase();
      if (seen.has(key)) return undefined;
      seen.add(key);
      if (expirationKeys.has(key)) {
        const expiresAt = parseVideoExpiration(value);
        if (expiresAt === undefined || expiresAt <= createdAt) return undefined;
        expiration = Math.min(expiration, expiresAt);
        latestExpiration = Math.max(latestExpiration, expiresAt);
      } else if (
        listedHost &&
        signatureKeys.has(key) &&
        !hasSignature &&
        /^[A-Za-z0-9._~+/=-]{1,512}$/.test(value)
      ) {
        hasSignature = true;
      } else {
        return undefined;
      }
    }
    if (
      hasSignature &&
      (!Number.isFinite(expiration) ||
        (format === 'v1' && latestExpiration > createdAt + CACHE_TTL_MS))
    ) {
      return undefined;
    }
    return { expiresAt: expiration, permanent: listedHost && !raw.includes('?') };
  }
}

async function openTicketFile(
  root: string,
  directory: string,
  fileName: string,
): Promise<FileHandle | undefined> {
  let handle: FileHandle | undefined;
  try {
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory()) return undefined;
    const directoryInfo = directory === root ? rootInfo : await lstat(directory);
    if (!directoryInfo.isDirectory()) return undefined;
    // Windows 上还要核对解析后的路径，避免将指向其他目录的 junction 当成票据目录。
    if (process.platform === 'win32' && relative(directory, await realpath(directory))) {
      return undefined;
    }
    handle = await openMatchingFile(resolve(directory, fileName));
    if (!handle) return undefined;
    const currentRoot = await lstat(root);
    const currentDirectory = directory === root ? currentRoot : await lstat(directory);
    if (sameDirectory(rootInfo, currentRoot) && sameDirectory(directoryInfo, currentDirectory)) {
      return handle;
    }
  } catch {
    // Missing or unsafe ticket directories fall back to the next storage source.
  }
  await handle?.close().catch(() => undefined);
  return undefined;
}

function sameDirectory(expected: Stats, actual: Stats): boolean {
  return actual.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino;
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '');
}

function readHosts(names: string[], environment?: CdnOptions['environment']): string[] {
  return names.flatMap((name) => {
    const value = environment?.[name]?.trim();
    if (!value) return [];
    try {
      return [normalizeHost(new URL(value).hostname)];
    } catch {
      return [];
    }
  });
}

async function matchingFile(path: string, expectedSize?: number): Promise<Stats | undefined> {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || stats.size <= 0) return undefined;
    if (expectedSize !== undefined) {
      const age = Date.now() - Math.floor(stats.mtimeMs);
      if (stats.size !== expectedSize || age < 0 || age >= CACHE_TTL_MS) return undefined;
    } else if (stats.size > MAX_TICKET_BYTES) {
      return undefined;
    }
    return stats;
  } catch {
    return undefined;
  }
}

async function openMatchingFile(
  path: string,
  expectedSize?: number,
): Promise<FileHandle | undefined> {
  const stats = await matchingFile(path, expectedSize);
  if (!stats) return undefined;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    const opened = await handle.stat();
    if (
      opened.isFile() &&
      opened.dev === stats.dev &&
      opened.ino === stats.ino &&
      opened.size === stats.size &&
      opened.mtimeMs === stats.mtimeMs
    ) {
      return handle;
    }
  } catch {
    // Missing or unreadable cache entries use the existing asset storage path.
  }
  await handle?.close().catch(() => undefined);
  return undefined;
}
