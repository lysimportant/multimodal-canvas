import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import https, { type RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AssistantNetworkError,
  AssistantNetworkService,
  MemoryAssistantNetworkAccessStore,
} from './assistant-network';

function response(body: string, contentType = 'text/html', status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

function mockHttps(
  reply: (
    url: URL,
  ) => { body: string | Buffer; status?: number; headers?: Record<string, string[]> } | undefined,
) {
  const requests: Array<{ url: URL; options: RequestOptions }> = [];
  vi.spyOn(https, 'request').mockImplementation(((
    url: URL,
    options: RequestOptions,
    respond: (message: IncomingMessage) => void,
  ) => {
    requests.push({ url, options });
    return Object.assign(new EventEmitter(), {
      end() {
        const result = reply(url);
        if (!result) return;
        const stream = new PassThrough();
        respond(
          Object.assign(stream, {
            statusCode: result.status ?? 200,
            headersDistinct: result.headers ?? { 'content-type': ['text/plain'] },
          }) as unknown as IncomingMessage,
        );
        stream.end(result.body);
      },
    });
  }) as typeof https.request);
  return requests;
}

function googleDnsReply(url: URL, a = '93.184.216.34', aaaa = '2606:4700::1111') {
  const ipv6 = url.searchParams.get('type') === 'AAAA';
  return {
    body: JSON.stringify({ Status: 0, Answer: [{ type: ipv6 ? 28 : 1, data: ipv6 ? aaaa : a }] }),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('assistant network access', () => {
  it('defaults disabled and enforces account-scoped optimistic revisions', async () => {
    const store = new MemoryAssistantNetworkAccessStore();
    expect(await store.get('a')).toEqual({ enabled: false, revision: 0 });
    expect(await store.save('a', { enabled: true, expectedRevision: 0 })).toEqual({
      enabled: true,
      revision: 1,
    });
    expect(await store.save('a', { enabled: false, expectedRevision: 0 })).toBeNull();
    expect(await store.get('b')).toEqual({ enabled: false, revision: 0 });
  });

  it('rejects SSRF destinations and private DNS answers', async () => {
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(),
      lookup: vi.fn(async () => [{ address: '10.0.0.1', family: 4 }]),
    });
    await expect(service.fetch('https://example.test/')).rejects.toMatchObject({
      code: 'network_ssrf_blocked',
    });
    await expect(service.fetch('http://example.test/')).rejects.toMatchObject({
      code: 'network_invalid_url',
    });
    await expect(service.fetch('https://user:pass@example.test/')).rejects.toMatchObject({
      code: 'network_invalid_url',
    });
  });

  it('rejects reserved IPv6 and embedded private IPv4 destinations before fetch', async () => {
    const fetchImpl = vi.fn();
    const service = new AssistantNetworkService({ fetchImpl });
    for (const url of [
      'https://[2001:db8::1]/',
      'https://[::10.0.0.1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[64:ff9b::c000:0204]/',
      'https://[2002:c0a8:0101::]/',
    ]) {
      await expect(service.fetch(url)).rejects.toMatchObject({ code: 'network_ssrf_blocked' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps Google DNS disabled by default', async () => {
    vi.stubEnv('ASSISTANT_NETWORK_DNS', '');
    const requests = mockHttps(() => undefined);
    const service = new AssistantNetworkService({
      lookup: async () => [{ address: '198.18.0.9', family: 4 }],
    });

    await expect(service.fetch('https://www.mozilla.org/')).rejects.toMatchObject({
      code: 'network_ssrf_blocked',
    });
    expect(requests).toHaveLength(0);
  });

  it('queries only the public hostname and pins the page connection to all checked answers', async () => {
    vi.stubEnv('ASSISTANT_NETWORK_DNS', 'google');
    const requests = mockHttps((url) =>
      url.hostname === 'dns.google'
        ? googleDnsReply(url)
        : {
            body: gzipSync('text from the page'),
            headers: { 'content-encoding': ['gzip'], 'content-type': ['text/plain'] },
          },
    );
    const lookup = vi.fn(async () => [
      { address: '198.18.0.9', family: 4 },
      { address: '198.19.0.9', family: 4 },
    ]);
    const service = new AssistantNetworkService({ lookup });

    const url = 'https://www.mozilla.org:8443/private-path?q=private-query';
    await expect(service.fetch(url)).resolves.toMatchObject({
      url,
      content: '[不可信外部内容]\ntext from the page',
      contentType: 'text/plain',
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('www.mozilla.org', { all: true });
    expect(requests.map(({ url: requested }) => requested.href)).toEqual([
      'https://dns.google/resolve?name=www.mozilla.org&type=A',
      'https://dns.google/resolve?name=www.mozilla.org&type=AAAA',
      url,
    ]);
    for (const { url: requested, options } of requests.slice(0, 2)) {
      const accept = vi.fn();
      options.lookup?.(requested.hostname, { all: true }, accept);
      expect(accept).toHaveBeenCalledWith(null, [
        { address: '8.8.8.8', family: 4 },
        { address: '8.8.4.4', family: 4 },
      ]);
    }
    const { options } = requests[2];
    expect(options).toMatchObject({ agent: false, method: 'GET', rejectUnauthorized: true });
    expect(options.headers).not.toHaveProperty('cookie');
    expect(options.headers).not.toHaveProperty('authorization');
    const dial = vi.fn();
    options.lookup?.('www.mozilla.org', { all: true }, dial);
    expect(dial).toHaveBeenCalledWith(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
  });

  it('keeps internal names, direct IPs and mixed system DNS results away from Google DNS', async () => {
    vi.stubEnv('ASSISTANT_NETWORK_DNS', 'google');
    const requests = mockHttps(() => undefined);
    const service = new AssistantNetworkService({
      lookup: async (hostname) => [
        { address: '198.18.0.9', family: 4 },
        ...(hostname === 'www.mozilla.org' ? [{ address: '93.184.216.34', family: 4 }] : []),
      ],
    });

    for (const hostname of [
      'intranet',
      'printer.home.arpa',
      'api.corp',
      'api.internal',
      '198.18.0.9',
      'www.mozilla.org',
    ]) {
      await expect(service.fetch(`https://${hostname}/`)).rejects.toMatchObject({
        code: 'network_ssrf_blocked',
      });
    }
    expect(requests).toHaveLength(0);
  });

  it('applies the same DNS validation to redirect destinations', async () => {
    vi.stubEnv('ASSISTANT_NETWORK_DNS', 'google');
    const requests = mockHttps((url) =>
      url.hostname === 'dns.google'
        ? googleDnsReply(url, '93.184.216.34', 'fd00::1')
        : { body: '', status: 302, headers: { location: ['https://www.mozilla.org/'] } },
    );
    const service = new AssistantNetworkService({
      lookup: async (hostname) => [
        { address: hostname === 'www.mozilla.org' ? '198.18.0.9' : '93.184.216.34', family: 4 },
      ],
    });

    await expect(service.fetch('https://www.wikipedia.org/')).rejects.toMatchObject({
      code: 'network_ssrf_blocked',
    });
    expect(requests.map(({ url }) => url.hostname)).toEqual([
      'www.wikipedia.org',
      'dns.google',
      'dns.google',
    ]);
  });

  it('cancels both Google DNS queries within the existing request timeout', async () => {
    vi.stubEnv('ASSISTANT_NETWORK_DNS', 'google');
    vi.useFakeTimers();
    try {
      const requests = mockHttps(() => undefined);
      const service = new AssistantNetworkService({
        lookup: async () => [{ address: '198.18.0.9', family: 4 }],
      });
      const rejected = expect(service.fetch('https://www.mozilla.org/')).rejects.toMatchObject({
        code: 'network_timeout',
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      expect(requests).toHaveLength(2);
      expect(requests.every(({ options }) => options.signal?.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a DNS lookup that never resolves', async () => {
    vi.useFakeTimers();
    try {
      const service = new AssistantNetworkService({
        fetchImpl: vi.fn(),
        lookup: vi.fn(() => new Promise<Array<{ address: string; family: number }>>(() => {})),
      });
      const pending = service.fetch('https://example.test/dns-hanging');
      const rejected = expect(pending).rejects.toMatchObject({ code: 'network_timeout' });
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a hanging response body at the shared timeout', async () => {
    vi.useFakeTimers();
    try {
      const body = new ReadableStream<Uint8Array>({ start() {} });
      const service = new AssistantNetworkService({
        fetchImpl: vi.fn(
          async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
        ),
        lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
      });
      const pending = service.fetch('https://example.test/hanging');
      const rejected = expect(pending).rejects.toMatchObject({ code: 'network_timeout' });
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks redirect targets and strips HTML into untrusted text', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://next.test/page' } }),
      )
      .mockResolvedValueOnce(
        response(
          '<html><title>Title</title><script>bad()</script><p>Hello <b>world</b></p></html>',
        ),
      );
    const lookup = vi.fn(async (hostname: string) => {
      if (hostname === 'next.test') return [{ address: '93.184.216.34', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    });
    const service = new AssistantNetworkService({ fetchImpl, lookup });
    const result = await service.fetch('https://first.test/page');
    expect(result).toMatchObject({
      url: 'https://next.test/page',
      title: '[\u4e0d\u53ef\u4fe1\u5916\u90e8\u5185\u5bb9] Title',
      contentType: 'text/html',
    });
    expect(result.content).toContain('[不可信外部内容]');
    expect(result.content).toContain('Hello world');
    expect(result.content).not.toContain('bad()');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized and non-text responses', async () => {
    const oversized = new Response('x'.repeat(1024 * 1024 + 1), {
      headers: { 'content-type': 'text/plain' },
    });
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(async () => oversized),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    await expect(service.fetch('https://example.test/')).rejects.toMatchObject({
      code: 'network_response_too_large',
    });
    const binary = new AssistantNetworkService({
      fetchImpl: vi.fn(async () => response('binary', 'image/png')),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    await expect(binary.fetch('https://example.test/')).rejects.toMatchObject({
      code: 'network_non_text',
    });
  });

  it('aborts a body reader that never produces another chunk', async () => {
    vi.useFakeTimers();
    try {
      let resolveRead: (() => void) | undefined;
      const reader = {
        read: () =>
          new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
            resolveRead = () => resolve({ done: true });
          }),
        cancel: vi.fn(async () => resolveRead?.()),
        releaseLock: vi.fn(),
      };
      const fakeResponse = {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: { getReader: () => reader },
      } as unknown as Response;
      const service = new AssistantNetworkService({
        fetchImpl: vi.fn(async () => fakeResponse),
        lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
      });
      const pending = service.fetch('https://example.test/');
      const rejected = expect(pending).rejects.toMatchObject({ code: 'network_timeout' });
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses bounded search results without returning search-page HTML', async () => {
    const html =
      '<a class="result__a" href="https://example.test/a">A</a><div class="result__snippet">Snippet</div>';
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(async () => response(html)),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    const results = await service.search('hello', 1);
    expect(results).toEqual([
      {
        title: '[不可信外部内容] A',
        url: 'https://example.test/a',
        snippet: '[不可信外部内容] Snippet',
      },
    ]);
  });

  it('unwraps DuckDuckGo links and keeps each complete snippet with its own result', async () => {
    const target = 'https://example.test/a?q=one%20two&mode=full';
    const html = `
      <div class="result results_links">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=ignored">Wrapped result</a>
        <a class="result__snippet" href="https://example.test/a">Read <b>this <em>full</em></b> snippet &amp; more.</a>
      </div>
      <div class="result results_links">
        <a href="https://example.test/b" class="result__a">No snippet</a>
      </div>
      <div class="result results_links">
        <a class="result__a" href="https://example.test/c">Direct result</a>
        <div class="result__snippet">Other <b>result</b> text</div>
      </div>`;
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(async () => response(html)),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });

    const results = await service.search('hello');
    expect(results).toEqual([
      {
        title: '[不可信外部内容] Wrapped result',
        url: target,
        snippet: '[不可信外部内容] Read this full snippet & more.',
      },
      {
        title: '[不可信外部内容] No snippet',
        url: 'https://example.test/b',
        snippet: '[不可信外部内容]',
      },
      {
        title: '[不可信外部内容] Direct result',
        url: 'https://example.test/c',
        snippet: '[不可信外部内容] Other result text',
      },
    ]);
  });

  it('validates decoded targets and does not unwrap links from lookalike hosts', async () => {
    const lookalike = 'https://duckduckgo.com.example.test/l/?uddg=https%3A%2F%2Fexample.test';
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2F127.0.0.1%2F">Private target</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2Fexample.test%2F">Plain HTTP target</a>
      <a class="result__a" href="${lookalike}">Lookalike host</a>`;
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(async () => response(html)),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });

    expect(await service.search('hello')).toEqual([
      { title: '[不可信外部内容] Lookalike host', url: lookalike, snippet: '[不可信外部内容]' },
    ]);
  });

  it('reports a search verification page as an upstream failure', async () => {
    const service = new AssistantNetworkService({
      fetchImpl: vi.fn(async () =>
        response('<form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form>'),
      ),
      lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    });

    await expect(service.search('hello')).rejects.toMatchObject({
      code: 'network_search_failed',
      status: 502,
    });
  });

  it('supports an explicitly configured MDN catalog and returns only bounded MDN docs', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        documents: [
          { title: 'Other host', mdn_url: '//other.test/docs/Web' },
          { title: 'Not docs', mdn_url: '/en-US/' },
          {
            title: 'Fetch API',
            mdn_url: '/en-US/docs/Web/API/Fetch_API',
            summary: 'Use <b>fetch</b> safely.',
          },
          { title: 'Second', mdn_url: '/en-US/docs/Web/API/Window/fetch' },
        ],
      }),
    );
    const service = new AssistantNetworkService({
      searchEndpoint: 'https://developer.mozilla.org/api/v1/search?locale=en-US',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl,
    });
    expect(await service.search('Fetch API', 1)).toEqual([
      {
        title: '[不可信外部内容] Fetch API',
        url: 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
        snippet: '[不可信外部内容] Use fetch safely.',
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://developer.mozilla.org/api/v1/search?locale=en-US&q=Fetch+API',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );
  });
});
