import { sanitizeExceptionForObservability } from '@multimodal-canvas/observability';
import type { AuthPrincipal } from './auth';

export type RunErrorFormatOptions = {
  unknownSubmission?: boolean;
};

export type UserVisibleRunError = {
  code: string;
  message: string;
};

const LEGACY_UNKNOWN_VIDEO_SUBMISSION_ERRORS = new Set([
  '原请求可能已经送达，禁止重复创建',
  '原节点请求可能已经送达，禁止重复创建',
]);

/** 仅管理员或受信任内部服务凭据可查看完整原始错误诊断。 */
export function canViewDetailedRunError(
  principal?: Pick<AuthPrincipal, 'role' | 'method'> | null,
): boolean {
  return principal?.role === 'admin' || principal?.method === 'api-token';
}

function redactPublicRunErrorUrls(value: string): string {
  return value
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
    .replace(/\bdata:[^\s"'<>]+/gi, '[REDACTED_URL]')
    .replace(
      /\b\/v1\/assets\/[^\s"'<>?#]+(?:\/versions\/\d+)?\/content[?#][^\s"'<>]*/gi,
      '[REDACTED_URL]',
    );
}

function sanitizeBaseRunError(rawError: string): string {
  return redactPublicRunErrorUrls(
    sanitizeExceptionForObservability(new Error(rawError)).message,
  ).slice(0, 2_000);
}

/**
 * 去除货币符号、金额及所有带小数点的数字，避免向普通用户暴露计费与单价细节，
 * 同时保留非金额整数、中文提示与可读标点。
 */
function stripCurrencyAndDecimals(value: string): string {
  return value
    .replace(/(?:(?<!\w)[+-])?[¥￥$€£₩₽₹฿₫¢￠]\s*[+-]?\d[\d,]*(?:\.\d+)?/g, '')
    .replace(/(?:(?<!\w)[+-])?\d[\d,]*(?:\.\d+)?\s*[¥￥$€£₩₽₹฿₫¢￠]/g, '')
    .replace(/[¥￥$€£₩₽₹฿₫¢￠]+/g, '')
    .replace(/\b(?:USD|CNY|RMB|HKD|EUR|GBP|JPY|KRW|USDT)\b\s*[:=]?\s*[+-]?\d[\d,]*(?:\.\d+)?/gi, '')
    .replace(
      /(?:(?<!\w)[+-])?\d[\d,]*(?:\.\d+)?\s*(?:USD|CNY|RMB|HKD|EUR|GBP|JPY|KRW|USDT)(?![A-Za-z0-9_])/gi,
      '',
    )
    .replace(
      /(?:(?<!\w)[+-])?\d[\d,]*(?:\.\d+)?\s*(?:人民币|美元|美金|港币|欧元|英镑|日元|元(?![素数]))/g,
      '',
    )
    .replace(/(?:(?<!\w)[+-])?\d[\d,]*(?:\.\d+)+/g, '')
    .replace(/(?<![A-Za-z0-9_.])\.\d+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,，。；;：:)\]）】])/g, '$1')
    .replace(/([(\[（【])[ \t]+/g, '$1')
    .trim();
}

/** 将原始错误脱敏为普通用户可读的文本：保留原因详情，移除凭据、链接、货币金额与小数。 */
export function formatUserVisibleRunError(
  rawError: string,
  options?: RunErrorFormatOptions,
): UserVisibleRunError {
  const raw = rawError.trim();
  const isUnknownSubmission =
    Boolean(options?.unknownSubmission) ||
    LEGACY_UNKNOWN_VIDEO_SUBMISSION_ERRORS.has(raw) ||
    /原(?:节点)?请求可能已经送达/.test(raw);
  const code = isUnknownSubmission ? 'SUBMISSION_UNKNOWN' : 'RUN_FAILED';
  const message = stripCurrencyAndDecimals(sanitizeBaseRunError(raw)) || '生成失败，请稍后重试';
  return { code, message };
}

/** 按查看者权限格式化 Run 错误：管理员保留脱敏后的完整诊断，非管理员隐藏货币符号、金额与小数。 */
export function formatRunErrorForViewer(
  rawError: string,
  detailedError: boolean,
  options?: RunErrorFormatOptions,
): string {
  if (detailedError) {
    return sanitizeBaseRunError(rawError);
  }
  return formatUserVisibleRunError(rawError, options).message;
}
