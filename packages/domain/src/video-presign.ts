const PRESIGNED_GET_PARAMETERS = new Set([
  'X-Amz-Algorithm',
  'X-Amz-Credential',
  'X-Amz-Date',
  'X-Amz-Expires',
  'X-Amz-SignedHeaders',
  'X-Amz-Signature',
]);
const RESPONSE_DISPOSITION_PARAMETER = 'response-content-disposition';

const EXPIRY_KEYS = new Set(['expires', 'expire', 'expiry', 'expiration', 'expiresat', 'exp']);
const PREVIEW_SIGNATURE_KEYS = new Set(['sign', 'signature', 'sig']);
const PREVIEW_MEDIA_KEYS = new Set([
  'v',
  'version',
  'format',
  'quality',
  'width',
  'height',
  'download',
  'filename',
  'key-pair-id',
]);
const SHORT_PREVIEW_MS = 2 * 60 * 1000;
const SIGNED_PREVIEW_MS = 30 * 60 * 1000;

export function parseVideoExpiration(value: string): number | undefined {
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  if (/^\d{13}$/.test(value)) return Number(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value))
    return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

// 仅用于匿名取片已成功的临时预览。签名的原始编码、顺序和大小写不能改写。
// 域名、站点和存储隔离由调用方校验。不要将不明用途的账户凭据当成视频签名。
export function videoPreviewLimits(url: URL, createdAt: number) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return;
  if (url.searchParams.has('X-Amz-Algorithm')) {
    const expiresAt = parseVideoPresignExpiry(url, createdAt);
    return expiresAt === undefined ? undefined : { expiresAt, ttl: SIGNED_PREVIEW_MS };
  }
  const seen = new Set<string>();
  let expiresAt = Infinity;
  let signed = false;
  for (const [key, value] of url.searchParams) {
    const name = key.toLowerCase();
    if (seen.has(name)) return;
    seen.add(name);
    if (EXPIRY_KEYS.has(name)) {
      const expiry = parseVideoExpiration(value);
      if (expiry === undefined || expiry <= createdAt) return;
      expiresAt = Math.min(expiresAt, expiry);
    } else if (PREVIEW_SIGNATURE_KEYS.has(name)) {
      if (signed || !/^[A-Za-z0-9._~+/=-]{1,1024}$/.test(value)) return;
      signed = true;
    } else if (name === RESPONSE_DISPOSITION_PARAMETER) {
      if (!isSafeContentDisposition(value)) return;
    } else if (!PREVIEW_MEDIA_KEYS.has(name) || !/^[\p{L}\p{N} ._~-]{1,256}$/u.test(value)) {
      return;
    }
  }
  return {
    expiresAt,
    ttl: signed && Number.isFinite(expiresAt) ? SIGNED_PREVIEW_MS : SHORT_PREVIEW_MS,
  };
}

/**
 * Parse the expiry of a standard S3 SigV4 presigned HTTPS GET URL.
 *
 * Host restrictions and a successful unauthenticated GET are enforced by the caller.
 * This validates URL shape and expiry. The upstream verifies the actual signature.
 */
export function parseVideoPresignExpiry(url: URL, now: number): number | undefined {
  try {
    return parseExpiry(url, now);
  } catch {
    return undefined;
  }
}

function parseExpiry(url: URL, now: number): number | undefined {
  if (
    !(url instanceof URL) ||
    url.protocol !== 'https:' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    !Number.isSafeInteger(now) ||
    now < 0
  )
    return undefined;

  const parameters = new Map<string, string>();
  let disposition: string | undefined;
  let hasOperation = false;
  for (const [name, value] of url.searchParams) {
    if (name === 'x-id') {
      if (hasOperation || value !== 'GetObject') return undefined;
      hasOperation = true;
      continue;
    }
    if (name === RESPONSE_DISPOSITION_PARAMETER) {
      if (disposition !== undefined || !isSafeContentDisposition(value)) return undefined;
      disposition = value;
      continue;
    }
    if (!PRESIGNED_GET_PARAMETERS.has(name) || parameters.has(name)) return undefined;
    parameters.set(name, value);
  }
  if (parameters.size !== PRESIGNED_GET_PARAMETERS.size) return undefined;

  if (parameters.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return undefined;
  if (parameters.get('X-Amz-SignedHeaders') !== 'host') return undefined;

  const credential = parameters.get('X-Amz-Credential');
  const date = parameters.get('X-Amz-Date');
  const expires = parameters.get('X-Amz-Expires');
  const signature = parameters.get('X-Amz-Signature');
  if (
    !credential ||
    !date ||
    !expires ||
    !signature ||
    !/^(?:[A-Z0-9]{16,128}|[a-f0-9]{32})\/\d{8}\/[a-z0-9-]{1,63}\/s3\/aws4_request$/.test(
      credential,
    ) ||
    !/^\d{8}T\d{6}Z$/.test(date) ||
    !/^[1-9]\d{0,5}$/.test(expires) ||
    !/^[a-f0-9]{64}$/.test(signature)
  ) {
    return undefined;
  }

  const [, scopeDate] = credential.split('/');
  if (scopeDate !== date.slice(0, 8)) return undefined;

  const signedAt = parseAmzDate(date);
  const durationSeconds = Number(expires);
  if (signedAt === undefined || signedAt > now || durationSeconds > 604800) {
    return undefined;
  }

  const expiresAt = signedAt + durationSeconds * 1000;
  return Number.isSafeInteger(expiresAt) && expiresAt > now ? expiresAt : undefined;
}

function isSafeContentDisposition(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const match = /^\s*(inline|attachment)\s*/i.exec(value);
  if (!match) return false;

  let offset = match[0].length;
  const seen = new Set<string>();
  while (offset < value.length) {
    if (value[offset] !== ';') return false;
    const parameter = /^;\s*(filename\*?)\s*=\s*/i.exec(value.slice(offset));
    if (!parameter) return false;
    const name = parameter[1].toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    offset += parameter[0].length;

    if (name === 'filename*') {
      const encoded = /^UTF-8''((?:[A-Za-z0-9!#$&+.^_`|~-]|%[A-Fa-f0-9]{2})+)/i.exec(
        value.slice(offset),
      );
      if (!encoded) return false;
      try {
        if (/[\u0000-\u001f\u007f]/.test(decodeURIComponent(encoded[1]))) return false;
      } catch {
        return false;
      }
      offset += encoded[0].length;
      continue;
    }

    if (value[offset] === '"') {
      offset += 1;
      let closed = false;
      while (offset < value.length) {
        if (value[offset] === '\\') {
          if (offset + 1 >= value.length || /[\r\n\u0000-\u001f\u007f]/.test(value[offset + 1])) {
            return false;
          }
          offset += 2;
        } else if (value[offset] === '"') {
          offset += 1;
          closed = true;
          break;
        } else {
          offset += 1;
        }
      }
      if (!closed) return false;
    } else {
      const filename = /^[!#$%&'+.^_`|~0-9A-Za-z-]+/.exec(value.slice(offset));
      if (!filename) return false;
      offset += filename[0].length;
    }
  }
  return true;
}

function parseAmzDate(value: string): number | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return undefined;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(hour, minute, second, 0);

  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) {
    return undefined;
  }

  const timestamp = parsed.getTime();
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : undefined;
}
