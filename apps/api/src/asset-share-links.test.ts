import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAssetShareLink } from './asset-share-links';
import { ASSET_SHARE_TTL_MS, verifyAssetShareToken } from './asset-shares';

const input = { assetId: 'synthetic-asset', ownerId: 'synthetic-owner', version: 3 };
const secret = 'synthetic-asset-share-link-secret';
const now = Date.UTC(2026, 10, 16, 10);

afterEach(() => vi.useRealTimers());

describe('固定版本的分享页链接', () => {
  it.each([
    ['http://localhost:8080', 'http://localhost:8080'],
    ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
    ['http://[::1]:8080', 'http://[::1]:8080'],
    ['http://localhost', 'http://localhost'],
    ['http://127.0.0.1', 'http://127.0.0.1'],
    ['http://[::1]', 'http://[::1]'],
    ['http://LOCALHOST:8080', 'http://localhost:8080'],
    ['https://canvas.example.test', 'https://canvas.example.test'],
    ['https://canvas.example.test:8443/app/', 'https://canvas.example.test:8443'],
    ['https://203.0.113.8:8443/', 'https://203.0.113.8:8443'],
    ['https://[2001:db8::1]:8443/', 'https://[2001:db8::1]:8443'],
    [' https://canvas.example.test/ ', 'https://canvas.example.test'],
  ])('合法部署地址%s使用可信origin与/share', (webUrl, origin) => {
    const share = createAssetShareLink(input, { secret, webUrl, now });
    expect(share).toBeDefined();
    const url = new URL(share!.url);
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe('/share');
    expect(url.search).toBe('');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(url.hash).toMatch(/^#token=v1\./);
  });

  it('默认生成永久有效分享令牌，并继续兼容显式七天有效期的到期校验', () => {
    const share = createAssetShareLink(input, {
      secret,
      webUrl: 'https://canvas.example.test',
      now,
    })!;
    const token = new URLSearchParams(new URL(share.url).hash.slice(1)).get('token')!;
    expect(ASSET_SHARE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(share).toEqual({
      url: `https://canvas.example.test/share#token=${encodeURIComponent(token)}`,
      expiresAt: null,
      version: 3,
    });
    expect(verifyAssetShareToken(token, secret, now)).toEqual({
      purpose: 'asset-share',
      ...input,
    });
    expect(verifyAssetShareToken(token, secret, now + 100 * 365 * 24 * 60 * 60 * 1000)).toEqual({
      purpose: 'asset-share',
      ...input,
    });
    expect(verifyAssetShareToken(token, 'another-synthetic-secret', now)).toBeUndefined();
    expect(share.url).not.toContain(input.assetId);
    expect(share.url).not.toContain(input.ownerId);
    expect(share.url).not.toContain(secret);
    expect(Object.keys(share).sort()).toEqual(['expiresAt', 'url', 'version']);

    const timed = createAssetShareLink(input, {
      secret,
      webUrl: 'https://canvas.example.test',
      now,
      ttlMs: ASSET_SHARE_TTL_MS,
    })!;
    const timedToken = new URLSearchParams(new URL(timed.url).hash.slice(1)).get('token')!;
    const expiresAt = now + ASSET_SHARE_TTL_MS;
    expect(timed.expiresAt).toBe(new Date(expiresAt).toISOString());
    expect(verifyAssetShareToken(timedToken, secret, expiresAt - 1)).toEqual({
      purpose: 'asset-share',
      ...input,
      expiresAt,
    });
    expect(verifyAssetShareToken(timedToken, secret, expiresAt)).toBeUndefined();
  });

  it('默认永久有效；重复签发不透明随机令牌', () => {
    const options = { secret, webUrl: 'https://canvas.example.test' };
    const first = createAssetShareLink(input, options)!;
    const second = createAssetShareLink(input, options)!;
    expect(first.expiresAt).toBeNull();
    expect(first.url).not.toBe(second.url);
    expect(first.version).toBe(input.version);
  });

  it('只签入合同规定的资产身份，不转发调用方额外字段', () => {
    const extendedInput = { ...input, accessToken: 'synthetic-unrelated-login-token' };
    const share = createAssetShareLink(extendedInput, {
      secret,
      webUrl: 'https://canvas.example.test',
      now,
    })!;
    const token = new URLSearchParams(new URL(share.url).hash.slice(1)).get('token')!;
    expect(verifyAssetShareToken(token, secret, now)).toEqual({
      purpose: 'asset-share',
      ...input,
    });
  });

  it('仅未配置webUrl且显式允许时采用本地8080默认', () => {
    expect(createAssetShareLink(input, { secret, now })).toBeUndefined();
    expect(createAssetShareLink(input, { secret, now, allowLocalDefault: false })).toBeUndefined();
    const share = createAssetShareLink(input, { secret, now, allowLocalDefault: true })!;
    expect(new URL(share.url).origin).toBe('http://localhost:8080');
    const configured = createAssetShareLink(input, {
      secret,
      now,
      allowLocalDefault: true,
      webUrl: 'https://canvas.example.test',
    })!;
    expect(new URL(configured.url).origin).toBe('https://canvas.example.test');
  });

  it.each([undefined, '', ' ', '\t\n'])('缺少有效secret时不签发链接：%j', (missingSecret) => {
    expect(
      createAssetShareLink(input, {
        secret: missingSecret,
        webUrl: 'https://canvas.example.test',
        now,
      }),
    ).toBeUndefined();
    expect(
      createAssetShareLink(input, { secret: missingSecret, allowLocalDefault: true, now }),
    ).toBeUndefined();
  });

  it.each([
    '',
    ' ',
    '\t\n',
    'not-a-url',
    '/relative',
    '//canvas.example.test',
    'ftp://canvas.example.test',
    'file:///share',
    'javascript:alert(1)',
    'data:text/plain,share',
    'https:canvas.example.test',
    'https:///canvas.example.test',
    'https://user@canvas.example.test',
    'https://user:password@canvas.example.test',
    'https://@canvas.example.test',
    'https://:password@canvas.example.test',
    'https://canvas.example.test?foo=bar',
    'https://canvas.example.test?',
    'https://canvas.example.test#fragment',
    'https://canvas.example.test#',
    'https://canvas.example.test:65536',
    'https://canvas.example.test:not-a-port',
    'https://canvas.example.test\\other',
    'https://canvas.example.test/with space',
    'https://canvas.exa\nmple.test',
    'http://canvas.example.test',
    'http://203.0.113.8',
    'http://[2001:db8::1]',
    'http://localhost.example.test',
    'http://localhost.',
    'http://localhost%2eexample.test',
    'http://127.0.0.1.example.test',
    'http://127.0.0.2',
    'http://127.1',
    'http://2130706433',
    'http://0x7f000001',
    'http://0177.0.0.1',
    'http://127.000.000.001',
    'http://[0:0:0:0:0:0:0:1]',
    'http://[::ffff:127.0.0.1]',
    'http://local%68ost',
    'http://user@localhost',
    'http://localhost@canvas.example.test',
  ])('错误配置%s返回undefined，显式允许默认也不静默fallback', (webUrl) => {
    expect(createAssetShareLink(input, { secret, webUrl, now })).toBeUndefined();
    expect(
      createAssetShareLink(input, { secret, webUrl, now, allowLocalDefault: true }),
    ).toBeUndefined();
  });
});
