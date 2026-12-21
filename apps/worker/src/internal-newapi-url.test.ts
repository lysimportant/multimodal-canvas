import { describe, expect, it, vi } from 'vitest';
import {
  createInternalNewApiFetch,
  parseTrustedNewApiInternalOrigin,
  rewriteTrustedNewApiUrl,
} from './internal-newapi-url';

describe('internal-newapi-url', () => {
  it('任一环境变量缺失时返回 undefined，非法或含凭据 URL 时抛出错误', () => {
    expect(parseTrustedNewApiInternalOrigin({})).toBeUndefined();
    expect(
      parseTrustedNewApiInternalOrigin({ NEW_API_ISSUER: 'https://api.lolicon.beer' }),
    ).toBeUndefined();
    expect(
      parseTrustedNewApiInternalOrigin({ NEW_API_INTERNAL_BASE_URL: 'http://new-api:3000' }),
    ).toBeUndefined();
    expect(
      parseTrustedNewApiInternalOrigin({
        NEW_API_ISSUER: 'https://api.lolicon.beer/v1',
        NEW_API_INTERNAL_BASE_URL: 'http://new-api:3000/',
      }),
    ).toEqual({
      publicOrigin: 'https://api.lolicon.beer',
      internalOrigin: 'http://new-api:3000',
    });
    expect(() =>
      parseTrustedNewApiInternalOrigin({
        NEW_API_ISSUER: 'https://user:pass@api.lolicon.beer',
        NEW_API_INTERNAL_BASE_URL: 'http://new-api:3000',
      }),
    ).toThrow('不允许包含凭据');
    expect(() =>
      parseTrustedNewApiInternalOrigin({
        NEW_API_ISSUER: 'https://api.lolicon.beer',
        NEW_API_INTERNAL_BASE_URL: 'ftp://new-api:3000',
      }),
    ).toThrow('HTTP/HTTPS');
  });

  it('仅改写严格匹配 publicOrigin 或 internalOrigin 的 URL 并保留路径与查询参数', () => {
    const config = {
      publicOrigin: 'https://api.lolicon.beer',
      internalOrigin: 'http://new-api:3000',
    };
    expect(
      rewriteTrustedNewApiUrl(
        'https://api.lolicon.beer/v1/videos/task_123/content?access=abc#frag',
        config,
      ),
    ).toEqual({
      url: 'http://new-api:3000/v1/videos/task_123/content?access=abc',
      trustedInternal: true,
    });
    expect(rewriteTrustedNewApiUrl('http://new-api:3000/v1/videos/task_123', config)).toEqual({
      url: 'http://new-api:3000/v1/videos/task_123',
      trustedInternal: true,
    });
    // 相似域名、带凭据、非匹配协议及第三方 URL 一律拒绝改写
    for (const untrusted of [
      'https://api.lolicon.beer.evil.com/v1/videos/task_123/content',
      'http://api.lolicon.beer/v1/videos/task_123/content',
      'https://user:pass@api.lolicon.beer/v1/videos/task_123/content',
      'https://cdn.example.com/video.mp4',
      'http://127.0.0.1:8080/internal',
    ]) {
      expect(rewriteTrustedNewApiUrl(untrusted, config)).toEqual({
        url: untrusted,
        trustedInternal: false,
      });
    }
  });

  it('createInternalNewApiFetch 仅重写匹配的请求 URL', async () => {
    const baseFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = createInternalNewApiFetch(baseFetch, {
      publicOrigin: 'https://api.lolicon.beer',
      internalOrigin: 'http://new-api:3000',
    });

    await wrapped('https://api.lolicon.beer/v1/videos', { method: 'POST' });
    await wrapped(new URL('https://api.lolicon.beer/v1/videos/task_1'));
    await wrapped('https://other.example.com/v1/videos');

    expect(baseFetch).toHaveBeenNthCalledWith(1, 'http://new-api:3000/v1/videos', {
      method: 'POST',
    });
    expect(baseFetch).toHaveBeenNthCalledWith(2, 'http://new-api:3000/v1/videos/task_1', undefined);
    expect(baseFetch).toHaveBeenNthCalledWith(3, 'https://other.example.com/v1/videos', undefined);
  });
});
