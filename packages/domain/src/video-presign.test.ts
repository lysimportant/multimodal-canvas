import { describe, expect, it } from 'vitest';
import { parseVideoPresignExpiry, videoPreviewLimits } from './video-presign.js';

const signedAt = Date.UTC(2025, 0, 2, 3, 4, 5);
const validUrl = new URL(
  'https://media.example/video.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
    '&X-Amz-Credential=ABCDEFGHIJKLMNOPQRST%2F20250102%2Fus-east-1%2Fs3%2Faws4_request' +
    '&X-Amz-Date=20250102T030405Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host' +
    '&X-Amz-Signature=' +
    'a'.repeat(64),
);

describe('videoPreviewLimits', () => {
  it('keeps an unbounded direct signature short, and honors the earliest signed expiry', () => {
    const url = new URL('https://cdn.example.com/movie.mp4?sig=a%2Bbc&quality=hd');
    expect(videoPreviewLimits(url, signedAt)).toEqual({ expiresAt: Infinity, ttl: 120_000 });
    url.searchParams.set('exp', String(signedAt + 90_000));
    url.searchParams.set('ExpiresAt', new Date(signedAt + 300_000).toISOString());
    expect(videoPreviewLimits(url, signedAt)).toEqual({
      expiresAt: signedAt + 90_000,
      ttl: 1_800_000,
    });
    expect(videoPreviewLimits(url, signedAt + 90_000)).toBeUndefined();
    url.searchParams.append('EXP', String(signedAt + 180_000));
    expect(videoPreviewLimits(url, signedAt)).toBeUndefined();
  });
});

describe('parseVideoPresignExpiry', () => {
  it('returns the expiry for a complete SigV4 HTTPS GET query', () => {
    expect(parseVideoPresignExpiry(validUrl, signedAt)).toBe(signedAt + 900_000);
  });

  it('accepts the maximum seven day lifetime and rejects expired URLs', () => {
    const sevenDays = new URL(validUrl);
    sevenDays.searchParams.set('X-Amz-Expires', '604800');
    expect(parseVideoPresignExpiry(sevenDays, signedAt)).toBe(signedAt + 604_800_000);
    expect(parseVideoPresignExpiry(validUrl, signedAt + 900_000)).toBeUndefined();
  });

  it.each([
    'inline',
    'attachment; filename="clip name.mp4"',
    "attachment; filename=clip.mp4; filename*=UTF-8''clip%20%E2%9C%93.mp4",
  ])('accepts safe response content disposition %s', (disposition) => {
    const url = new URL(validUrl);
    url.searchParams.set('response-content-disposition', disposition);
    expect(parseVideoPresignExpiry(url, signedAt)).toBe(signedAt + 900_000);
  });

  it.each([
    'inline\r\nSet-Cookie: injected',
    'inline; filename="bad\nname.mp4"',
    "attachment; filename*=UTF-8''video%0D%0A.mp4",
    'inline; unknown=value',
  ])('rejects unsafe response content disposition %s', (disposition) => {
    const url = new URL(validUrl);
    url.searchParams.set('response-content-disposition', disposition);
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it.each([
    ['non-HTTPS URL', 'protocol', 'http:'],
    ['URL credentials', 'username', 'user'],
    ['fragment', 'hash', '#fragment'],
  ])('rejects %s', (_label, property, value) => {
    const url = new URL(validUrl);
    Object.assign(url, { [property]: value });
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it.each([
    ['session token', 'X-Amz-Security-Token', 'synthetic-token'],
    ['unknown parameter', 'extra', 'value'],
    ['duplicate parameter', 'X-Amz-Expires', '900'],
  ])('rejects %s', (_label, name, value) => {
    const url = new URL(validUrl);
    url.searchParams.append(name, value);
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it.each([
    ['algorithm', 'X-Amz-Algorithm', 'AWS4-HMAC-SHA256A'],
    ['signed headers', 'X-Amz-SignedHeaders', 'host;range'],
    ['expiry duration', 'X-Amz-Expires', '0'],
    ['expiry upper bound', 'X-Amz-Expires', '604801'],
    ['signature structure', 'X-Amz-Signature', 'not-a-signature'],
    ['signing date', 'X-Amz-Date', '20250230T030405Z'],
    ['future signing date', 'X-Amz-Date', '20250102T030406Z'],
    [
      'credential scope service',
      'X-Amz-Credential',
      'ABCDEFGHIJKLMNOPQRST/20250102/us-east-1/s3-object/aws4_request',
    ],
    [
      'credential scope date',
      'X-Amz-Credential',
      'ABCDEFGHIJKLMNOPQRST/20250103/us-east-1/s3/aws4_request',
    ],
  ])('rejects malformed %s', (_label, name, value) => {
    const url = new URL(validUrl);
    url.searchParams.set(name, value);
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it('accepts a hexadecimal credential ID and keeps the original signed query intact', () => {
    const url = new URL(validUrl);
    url.searchParams.set(
      'X-Amz-Credential',
      'ab'.repeat(16) + '/20250102/cn-hongkong/s3/aws4_request',
    );
    url.searchParams.set('response-content-disposition', 'inline; filename="clip.mp4"');
    url.searchParams.set('X-Amz-Expires', '86500');
    const original = url.href;
    expect(parseVideoPresignExpiry(url, signedAt)).toBe(signedAt + 86_500_000);
    expect(url.href).toBe(original);
    url.port = '8080';
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it('allows only one optional S3 GetObject operation marker', () => {
    const url = new URL(validUrl);
    url.searchParams.append('x-id', 'GetObject');
    expect(parseVideoPresignExpiry(url, signedAt)).toBe(signedAt + 900_000);
    url.searchParams.append('x-id', 'GetObject');
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
    url.searchParams.set('x-id', 'PutObject');
    expect(parseVideoPresignExpiry(url, signedAt)).toBeUndefined();
  });

  it('rejects invalid now values', () => {
    expect(parseVideoPresignExpiry(validUrl, Number.NaN)).toBeUndefined();
    expect(parseVideoPresignExpiry(validUrl, -1)).toBeUndefined();
  });
});
