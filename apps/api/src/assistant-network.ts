import dns from 'node:dns';
import { isIP } from 'node:net';
import { TextDecoder } from 'node:util';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { type NewApiAccountService } from './newapi-account-service';
import { NewApiAccountError } from './newapi-account-client';
import { accountPreferences, updateAccountPreferences } from './assistant-instruction-store';
import { requestPinnedHttps, type NetworkAddress } from './assistant-network-transport';

export const ASSISTANT_NETWORK_MAX_BYTES = 1024 * 1024;
export const ASSISTANT_NETWORK_TIMEOUT_MS = 15_000;
export const ASSISTANT_NETWORK_MAX_REDIRECTS = 3;

export const assistantNetworkSettingsSchema = z
  .object({ enabled: z.boolean(), revision: z.number().int().nonnegative().safe() })
  .strict();
export type AssistantNetworkSettings = z.infer<typeof assistantNetworkSettingsSchema>;

export type AssistantNetworkAccessStore = {
  get(accountId: string): Promise<AssistantNetworkSettings>;
  save(
    accountId: string,
    value: { enabled: boolean; expectedRevision: number },
  ): Promise<AssistantNetworkSettings | null>;
};

const initialNetworkSettings: AssistantNetworkSettings = { enabled: false, revision: 0 };

function nextNetworkSettings(
  value: { enabled: boolean; expectedRevision: number },
  current: AssistantNetworkSettings,
): AssistantNetworkSettings | null {
  if (value.expectedRevision !== current.revision) return null;
  if (current.revision === Number.MAX_SAFE_INTEGER) {
    throw new NewApiAccountError(
      'assistant_network_revision_exhausted',
      '联网设置版本已达上限',
      409,
    );
  }
  return { enabled: value.enabled, revision: current.revision + 1 };
}

export class MemoryAssistantNetworkAccessStore implements AssistantNetworkAccessStore {
  private readonly records = new Map<string, AssistantNetworkSettings>();

  async get(accountId: string): Promise<AssistantNetworkSettings> {
    return { ...(this.records.get(accountId) ?? initialNetworkSettings) };
  }

  async save(
    accountId: string,
    value: { enabled: boolean; expectedRevision: number },
  ): Promise<AssistantNetworkSettings | null> {
    const current = this.records.get(accountId) ?? initialNetworkSettings;
    const next = nextNetworkSettings(value, current);
    if (next) this.records.set(accountId, next);
    return next && { ...next };
  }
}

function storedNetworkSettings(preferences: Prisma.JsonObject): AssistantNetworkSettings {
  if (!Object.hasOwn(preferences, 'assistantNetwork')) return { ...initialNetworkSettings };
  const parsed = assistantNetworkSettingsSchema.safeParse(preferences.assistantNetwork);
  if (!parsed.success)
    throw new NewApiAccountError('assistant_network_invalid', '保存的联网设置格式有误', 500);
  return parsed.data;
}

export class NewApiAssistantNetworkAccessStore implements AssistantNetworkAccessStore {
  constructor(private readonly service: NewApiAccountService) {}

  async get(accountId: string): Promise<AssistantNetworkSettings> {
    const identity = await this.service.identity(accountId);
    return storedNetworkSettings(accountPreferences(identity.preferences));
  }

  async save(
    accountId: string,
    value: { enabled: boolean; expectedRevision: number },
  ): Promise<AssistantNetworkSettings | null> {
    const identity = await this.service.identity(accountId);
    return updateAccountPreferences(this.service, identity, (preferences) => {
      const next = nextNetworkSettings(value, storedNetworkSettings(preferences));
      return next
        ? {
            preferences: { ...preferences, assistantNetwork: next },
            result: next,
          }
        : null;
    });
  }
}

export type AssistantNetworkSearchResult = { title: string; url: string; snippet: string };
export type AssistantNetworkFetchResult = {
  url: string;
  title?: string;
  content: string;
  contentType: string;
};

export type AssistantNetworkErrorCode =
  | 'network_invalid_query'
  | 'network_invalid_url'
  | 'network_ssrf_blocked'
  | 'network_dns_failed'
  | 'network_timeout'
  | 'network_fetch_failed'
  | 'network_redirect_limit'
  | 'network_response_too_large'
  | 'network_non_text'
  | 'network_search_failed';

export class AssistantNetworkError extends Error {
  constructor(
    readonly code: AssistantNetworkErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'AssistantNetworkError';
  }
}

type LookupFn = (hostname: string, options: { all: true }) => Promise<NetworkAddress[]>;

export type AssistantNetworkServiceOptions = {
  fetchImpl?: typeof globalThis.fetch;
  searchEndpoint?: string;
  lookup?: LookupFn;
  logger?: {
    info?: (value: unknown, message?: string) => void;
    warn?: (value: unknown, message?: string) => void;
  };
};

const UNTRUSTED_EXTERNAL_CONTENT = '[\u4e0d\u53ef\u4fe1\u5916\u90e8\u5185\u5bb9]';
const googleDnsAddresses: readonly NetworkAddress[] = [
  { address: '8.8.8.8', family: 4 },
  { address: '8.8.4.4', family: 4 },
];
const localDnsSuffixes = new Set([
  'alt',
  'arpa',
  'corp',
  'example',
  'example.com',
  'example.net',
  'example.org',
  'home',
  'internal',
  'intranet',
  'invalid',
  'lan',
  'local',
  'localdomain',
  'localnet',
  'localhost',
  'onion',
  'private',
  'test',
]);
const dnsAnswerSchema = z.object({
  Status: z.literal(0),
  TC: z.literal(false).optional(),
  Answer: z.array(z.object({ type: z.number().int(), data: z.string() })).optional(),
});

const textContentTypes = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-javascript',
]);

function isTextContentType(value: string): boolean {
  const mime = value.split(';', 1)[0].trim().toLowerCase();
  return mime.startsWith('text/') || textContentTypes.has(mime);
}

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)));
}

function stripHtml(value: string): string {
  return decodeHtml(
    value
      .replace(/<script[\s\S]*?(?:<\/script>|$)/gi, ' ')
      .replace(/<style[\s\S]*?(?:<\/style>|$)/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function normalizeHostname(value: string): string {
  return value
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

function ipv4Parts(value: string): number[] | undefined {
  if (!/^\d+(?:\.\d+){3}$/.test(value)) return undefined;
  const parts = value.split('.').map(Number);
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : undefined;
}

function isFakeDnsAddress(record: NetworkAddress): boolean {
  const parts = record.family === 4 && isIP(record.address) === 4 && ipv4Parts(record.address);
  return Boolean(parts && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19));
}

function mayUsePublicDns(hostname: string): boolean {
  const labels = hostname.split('.');
  return (
    hostname.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) &&
    /^(?:[a-z]{2,63}|xn--[a-z\d-]+)$/.test(labels[labels.length - 1]) &&
    !labels.some((_, index) => localDnsSuffixes.has(labels.slice(index).join('.')))
  );
}

function isBlockedIpv4(value: string): boolean {
  const parts = ipv4Parts(value);
  if (!parts) return false;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 ||
    (a === 192 && b === 2) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0)
  );
}

function ipv6Words(value: string): number[] | undefined {
  const normalized = normalizeHostname(value);
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    const v4 = ipv4Parts(normalized.slice(lastColon + 1));
    if (!v4) return undefined;
    const high = (v4[0] << 8) | v4[1];
    const low = (v4[2] << 8) | v4[3];
    const prefix = normalized.slice(0, lastColon) || '::';
    const words = ipv6Words(prefix);
    if (!words || words.length !== 8) return undefined;
    words[6] = high;
    words[7] = low;
    return words;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':').map((part) => parseInt(part, 16)) : [];
  const right =
    halves.length === 2 && halves[1] ? halves[1].split(':').map((part) => parseInt(part, 16)) : [];
  if ([...left, ...right].some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff))
    return undefined;
  const gap = 8 - left.length - right.length;
  if (halves.length === 1 && gap !== 0) return undefined;
  if (gap < 0) return undefined;
  return [...left, ...Array(gap).fill(0), ...right];
}

function isBlockedIpv6(value: string): boolean {
  const words = ipv6Words(value);
  if (!words || words.length !== 8 || value.includes('%')) return true;
  const first = words[0];
  const second = words[1];
  return (
    first < 0x2000 ||
    first > 0x3fff ||
    (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) ||
    first === 0x2002 ||
    (first === 0x3fff && second < 0x1000)
  );
}

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true;
}

function validateUrlInput(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AssistantNetworkError('network_invalid_url', 'URL 格式无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw new AssistantNetworkError('network_invalid_url', '仅允许不带凭据的 HTTPS URL');
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata.google' ||
    hostname === 'instance-data.ec2.internal'
  ) {
    throw new AssistantNetworkError('network_ssrf_blocked', '目标地址被网络安全策略拒绝');
  }
  if (isIP(hostname) && isBlockedAddress(hostname)) {
    throw new AssistantNetworkError('network_ssrf_blocked', '目标地址被网络安全策略拒绝');
  }
  return parsed;
}

function resolveSearchResultUrl(href: string, endpoint: URL): URL | undefined {
  try {
    const url = validateUrlInput(new URL(decodeHtml(href), endpoint).href);
    if (
      url.pathname === '/l/' &&
      (url.origin === 'https://duckduckgo.com' || url.origin === 'https://html.duckduckgo.com')
    ) {
      const target = url.searchParams.get('uddg');
      return target ? validateUrlInput(target) : undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

function parseSearchResults(
  html: string,
  endpoint: URL,
  limit: number,
): AssistantNetworkSearchResult[] {
  // MDN's public search API is scoped to its documentation. Only accept this
  // response shape when the operator explicitly chose the official endpoint.
  if (
    endpoint.origin === 'https://developer.mozilla.org' &&
    endpoint.pathname === '/api/v1/search'
  ) {
    const data = z
      .object({
        documents: z.array(
          z.object({
            mdn_url: z.string().max(2048),
            title: z.string().trim().min(1),
            summary: z.string().nullish(),
          }),
        ),
      })
      .safeParse(JSON.parse(html));
    if (!data.success)
      throw new AssistantNetworkError('network_search_failed', 'MDN 搜索响应格式无效', 502);
    const results: AssistantNetworkSearchResult[] = [];
    for (const doc of data.data.documents) {
      const url = resolveSearchResultUrl(doc.mdn_url, endpoint);
      if (
        !url ||
        url.origin !== endpoint.origin ||
        !url.pathname.includes('/docs/') ||
        url.href.length > 2048
      )
        continue;
      const snippet = stripHtml(doc.summary ?? '').slice(0, 800);
      results.push({
        title: `${UNTRUSTED_EXTERNAL_CONTENT} ${stripHtml(doc.title).slice(0, 300)}`,
        url: url.href,
        snippet: snippet ? `${UNTRUSTED_EXTERNAL_CONTENT} ${snippet}` : UNTRUSTED_EXTERNAL_CONTENT,
      });
      if (results.length === limit) break;
    }
    return results;
  }
  const verificationForm = /<form\b[^>]*\sid\s*=\s*(?:"challenge-form"|'challenge-form')/i;
  if (verificationForm.test(html)) {
    throw new AssistantNetworkError('network_search_failed', '搜索服务要求验证', 502);
  }

  const titlePattern =
    /<a\b(?=[^>]*\sclass\s*=\s*["'](?:[^"']*\s)?result__a(?:\s[^"']*)?["'])([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  const snippetPattern =
    /<(a|div|p|span)\b(?=[^>]*\sclass\s*=\s*["'](?:[^"']*\s)?result__snippet(?:\s[^"']*)?["'])[^>]*>([\s\S]*?)<\/\1\s*>/i;
  const resultBoundary = /<div\b[^>]*\sclass\s*=\s*["'](?:[^"']*\s)?result(?:\s[^"']*)?["']/i;
  const matches = [...html.matchAll(titlePattern)];
  const results: AssistantNetworkSearchResult[] = [];
  for (const [index, match] of matches.entries()) {
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(match[1]);
    if (!href) continue;
    const url = resolveSearchResultUrl(href[1] ?? href[2], endpoint)?.href;
    if (!url || url.length > 2048) continue;
    const title = stripHtml(match[2]).slice(0, 300);
    if (!title) continue;

    const following = html.slice(match.index + match[0].length, matches[index + 1]?.index);
    const nextResult = following.search(resultBoundary);
    const snippetMatch = snippetPattern.exec(
      nextResult === -1 ? following : following.slice(0, nextResult),
    );
    const snippet = snippetMatch ? stripHtml(snippetMatch[2]).slice(0, 800) : '';
    results.push({
      title: `${UNTRUSTED_EXTERNAL_CONTENT} ${title}`,
      url,
      snippet: snippet ? `${UNTRUSTED_EXTERNAL_CONTENT} ${snippet}` : UNTRUSTED_EXTERNAL_CONTENT,
    });
    if (results.length === limit) break;
  }
  return results;
}

async function readTextBody(response: Response, signal: AbortSignal): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength && Number(declaredLength) > ASSISTANT_NETWORK_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new AssistantNetworkError('network_response_too_large', '响应正文超过 1 MB', 413);
  }
  if (!response.body) {
    let abortListener: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      abortListener = () =>
        reject(
          new AssistantNetworkError('network_timeout', '\u7f51\u7edc\u8bf7\u6c42\u8d85\u65f6', 504),
        );
      if (signal.aborted) abortListener();
      else signal.addEventListener('abort', abortListener, { once: true });
    });
    let text: string;
    try {
      text = await Promise.race([response.text(), abortPromise]);
    } finally {
      if (abortListener) signal.removeEventListener('abort', abortListener);
    }
    if (new TextEncoder().encode(text).byteLength > ASSISTANT_NETWORK_MAX_BYTES)
      throw new AssistantNetworkError('network_response_too_large', '响应正文超过 1 MB', 413);
    return text;
  }
  const reader = response.body.getReader();
  const cancelOnAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancelOnAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw new AssistantNetworkError('network_timeout', '网络请求超时', 504);
      const next = await reader.read();
      if (next.done) {
        if (signal.aborted)
          throw new AssistantNetworkError(
            'network_timeout',
            '\u7f51\u7edc\u8bf7\u6c42\u8d85\u65f6',
            504,
          );
        break;
      }
      total += next.value.byteLength;
      if (total > ASSISTANT_NETWORK_MAX_BYTES) {
        await reader.cancel();
        throw new AssistantNetworkError('network_response_too_large', '响应正文超过 1 MB', 413);
      }
      chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', cancelOnAbort);
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

async function lookupGoogleDns(hostname: string, signal: AbortSignal): Promise<NetworkAddress[]> {
  const records = await Promise.all(
    (
      [
        ['A', 1, 4],
        ['AAAA', 28, 6],
      ] as const
    ).map(async ([kind, type, family]) => {
      const url = new URL('https://dns.google/resolve');
      url.searchParams.set('name', hostname);
      url.searchParams.set('type', kind);
      const response = await requestPinnedHttps(
        url,
        googleDnsAddresses,
        signal,
        'application/dns-json',
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('Google DNS returned an unsuccessful response');
      }
      const answer = dnsAnswerSchema.parse(JSON.parse(await readTextBody(response, signal)));
      return (answer.Answer ?? [])
        .filter((record) => record.type === 1 || record.type === 28)
        .map((record) => ({ address: record.data, family: record.type === type ? family : 0 }));
    }),
  );
  return records.flat();
}

export class AssistantNetworkService {
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly lookup: LookupFn;
  private readonly searchEndpoint: string;
  private readonly useGoogleDns: boolean;
  private readonly logger?: AssistantNetworkServiceOptions['logger'];

  constructor(options: AssistantNetworkServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.lookup =
      options.lookup ?? ((hostname, lookupOptions) => dns.promises.lookup(hostname, lookupOptions));
    this.searchEndpoint = options.searchEndpoint ?? 'https://html.duckduckgo.com/html/';
    this.useGoogleDns = process.env.ASSISTANT_NETWORK_DNS === 'google';
    this.logger = options.logger;
  }

  async search(query: string, limit = 5): Promise<AssistantNetworkSearchResult[]> {
    const normalized = query.trim();
    if (!normalized || normalized.length > 400 || /[\x00-\x1f\x7f]/.test(normalized))
      throw new AssistantNetworkError('network_invalid_query', '搜索查询无效');
    const started = Date.now();
    const remaining = () => Math.max(1, ASSISTANT_NETWORK_TIMEOUT_MS - (Date.now() - started));
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(10, limit)) : 5;
    const endpoint = validateUrlInput(this.searchEndpoint);
    endpoint.searchParams.set('q', normalized);
    try {
      const addresses = await this.resolveAddresses(endpoint, remaining());
      const response = await this.fetchWithTimeout(endpoint, addresses, remaining());
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new AssistantNetworkError(
          'network_search_failed',
          '搜索服务发生了不允许的重定向',
          502,
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new AssistantNetworkError('network_search_failed', '搜索服务返回错误状态', 502);
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (!isTextContentType(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new AssistantNetworkError('network_non_text', '搜索服务返回了非文本内容', 415);
      }
      const html = await this.readResponse(response, remaining());
      const results = parseSearchResults(html, endpoint, boundedLimit);
      this.log('info', endpoint.hostname, response.status, Date.now() - started);
      return results;
    } catch (error) {
      this.logError(endpoint.hostname, Date.now() - started, error);
      if (error instanceof AssistantNetworkError) throw error;
      throw new AssistantNetworkError('network_search_failed', '搜索服务暂时不可用', 502);
    }
  }

  async fetch(urlValue: string): Promise<AssistantNetworkFetchResult> {
    let url = validateUrlInput(urlValue);
    const started = Date.now();
    const remaining = () => Math.max(1, ASSISTANT_NETWORK_TIMEOUT_MS - (Date.now() - started));
    try {
      for (let redirects = 0; redirects <= ASSISTANT_NETWORK_MAX_REDIRECTS; redirects++) {
        const addresses = await this.resolveAddresses(url, remaining());
        const response = await this.fetchWithTimeout(url, addresses, remaining());
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => undefined);
          const location = response.headers.get('location');
          if (!location || redirects >= ASSISTANT_NETWORK_MAX_REDIRECTS)
            throw new AssistantNetworkError('network_redirect_limit', '重定向次数超过限制', 400);
          url = validateUrlInput(new URL(location, url).toString());
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new AssistantNetworkError('network_fetch_failed', '目标页面返回错误状态', 502);
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (!isTextContentType(contentType)) {
          await response.body?.cancel().catch(() => undefined);
          throw new AssistantNetworkError('network_non_text', '目标响应不是受支持的文本类型', 415);
        }
        const raw = await this.readResponse(response, remaining());
        const mime = contentType.split(';', 1)[0].trim().toLowerCase() || 'text/plain';
        const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';
        const titleMatch = isHtml ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw) : undefined;
        const content = `[不可信外部内容]\n${isHtml ? stripHtml(raw) : raw}`;
        const result: AssistantNetworkFetchResult = {
          url: url.toString(),
          ...(titleMatch
            ? {
                title: `[\u4e0d\u53ef\u4fe1\u5916\u90e8\u5185\u5bb9] ${stripHtml(titleMatch[1]).slice(0, 300)}`,
              }
            : {}),
          content,
          contentType: mime,
        };
        this.log('info', url.hostname, response.status, Date.now() - started);
        return result;
      }
      throw new AssistantNetworkError('network_redirect_limit', '重定向次数超过限制', 400);
    } catch (error) {
      this.logError(url.hostname, Date.now() - started, error);
      if (error instanceof AssistantNetworkError) throw error;
      throw new AssistantNetworkError('network_fetch_failed', '外部页面抓取失败', 502);
    }
  }

  private async resolveAddresses(url: URL, timeoutMs: number): Promise<NetworkAddress[]> {
    const hostname = normalizeHostname(url.hostname);
    const family = isIP(hostname);
    if (family) return [{ address: hostname, family }];
    const controller = new AbortController();
    let records: NetworkAddress[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new AssistantNetworkError('network_timeout', '网络请求超时', 504));
          controller.abort();
        }, timeoutMs);
      });
      const lookup = this.lookup(hostname, { all: true }).then((answers) => {
        controller.signal.throwIfAborted();
        return this.useGoogleDns &&
          mayUsePublicDns(hostname) &&
          answers.length > 0 &&
          answers.every(isFakeDnsAddress)
          ? lookupGoogleDns(hostname, controller.signal)
          : answers;
      });
      records = await Promise.race([lookup, timeout]);
    } catch (error) {
      if (error instanceof AssistantNetworkError) throw error;
      throw new AssistantNetworkError(
        'network_dns_failed',
        '\u76ee\u6807\u57df\u540d\u65e0\u6cd5\u89e3\u6790',
        400,
      );
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
    if (
      !records.length ||
      records.some(({ address, family }) => family !== isIP(address) || isBlockedAddress(address))
    )
      throw new AssistantNetworkError(
        'network_ssrf_blocked',
        '\u76ee\u6807\u5730\u5740\u88ab\u7f51\u7edc\u5b89\u5168\u7b56\u7565\u62d2\u7edd',
      );
    return records.map(({ address, family }) => ({ address, family }));
  }

  private async fetchWithTimeout(
    url: URL,
    addresses: readonly NetworkAddress[],
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await (this.fetchImpl
        ? this.fetchImpl(url.href, { method: 'GET', redirect: 'manual', signal: controller.signal })
        : requestPinnedHttps(url, addresses, controller.signal));
    } catch (error) {
      if (controller.signal.aborted)
        throw new AssistantNetworkError('network_timeout', '网络请求超时', 504);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async readResponse(response: Response, timeoutMs: number): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await readTextBody(response, controller.signal);
    } catch (error) {
      if (controller.signal.aborted)
        throw new AssistantNetworkError('network_timeout', '网络请求超时', 504);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private log(level: 'info', hostname: string, status: number, durationMs: number): void {
    this.logger?.[level]?.({ hostname, status, durationMs }, 'assistant network request');
  }

  private logError(hostname: string, durationMs: number, error: unknown): void {
    const code = error instanceof AssistantNetworkError ? error.code : 'network_fetch_failed';
    this.logger?.warn?.({ hostname, durationMs, code }, 'assistant network request failed');
  }
}
