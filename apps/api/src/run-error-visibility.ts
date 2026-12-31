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

function billingSuffix(raw: string): string {
  if (/费用已退还|已退还费用|已退款|已自动退款|\brefunded\b/i.test(raw)) {
    return '；费用已退还';
  }
  if (/本次未扣费|本次未扣积分|未扣费|未扣积分|\bnot\s+charged\b|\bno\s+charge\b/i.test(raw)) {
    return '；本次未扣费';
  }
  return '';
}

function classifyUserVisibleRunError(
  raw: string,
  options?: RunErrorFormatOptions,
): { code: string; base: string } {
  if (
    options?.unknownSubmission ||
    LEGACY_UNKNOWN_VIDEO_SUBMISSION_ERRORS.has(raw) ||
    /原(?:节点)?请求可能已经送达/.test(raw)
  ) {
    return {
      code: 'SUBMISSION_UNKNOWN',
      base: '提交状态未确认，请勿重复提交，稍后刷新查看',
    };
  }

  if (/已取消|用户取消|强行中断|已中断|\bcancelled\b|\bcanceled\b/i.test(raw)) {
    return { code: 'RUN_CANCELLED', base: '任务已取消' };
  }

  if (
    /内容规范|内容审核|审核未通过|安全审核|敏感内容|违规内容|content[_\s-]?policy|\bmoderation\b|\bsafety\b|\bnsfw\b|\bprohibited\b|\bunsafe\b/i.test(
      raw,
    )
  ) {
    return {
      code: 'CONTENT_BLOCKED',
      base: '内容审核未通过，请调整提示词或素材后重试',
    };
  }

  if (
    /素材过多|参考图过多|图片过多|视频过多|音频过多|too\s+many\s+(?:images?|videos?|audios?|files?|assets?|media|references?)|max[_\s-]?images?|exceed(?:s|ed)?\s+(?:the\s+)?(?:maximum|max)\s+(?:number\s+of\s+)?(?:images?|videos?|audios?|files?|assets?|references?)|(?:超过|超出|最多).{0,8}(?:张|个|段|份|条).{0,8}(?:图|视频|音频|素材|参考|文件)/i.test(
      raw,
    )
  ) {
    return {
      code: 'ASSET_TOO_MANY',
      base: '参考素材过多，请减少素材数量后重试',
    };
  }

  if (
    /至少\s*\d+\s*像素|宽和?高.*?(?:至少|不足|超过|不能|像素)|images?\[\d+\].*?像素|宽高比|aspect[\s_-]?ratio|\bdimensions?\b|分辨率.*?(?:过低|过高|不支持|超出|不合法)|resolution.*?(?:min|max|invalid|unsupported)/i.test(
      raw,
    )
  ) {
    return {
      code: 'ASSET_DIMENSION_INVALID',
      base: '参考素材尺寸或比例不符合要求，请调整后重试',
    };
  }

  if (
    /文件过大|体积过大|大小超过|payload\s+too\s+large|file\s+(?:is\s+)?too\s+large|file\s+size|\bHTTP\s*413\b|超过\s*\d+(?:\.\d+)?\s*(?:kb|mb|gb)/i.test(
      raw,
    )
  ) {
    return {
      code: 'ASSET_TOO_LARGE',
      base: '参考素材文件过大，请压缩或更换后重试',
    };
  }

  if (
    /格式不支持|不支持的.*?(?:格式|类型|图片|视频|音频)|unsupported[\s_-]*(?:format|mime|file[\s_-]*type|media[\s_-]*type)|invalid[\s_-]*mime|无法解码|\bcorrupt(?:ed)?\b/i.test(
      raw,
    )
  ) {
    return {
      code: 'ASSET_FORMAT_UNSUPPORTED',
      base: '参考素材格式不支持，请更换后重试',
    };
  }

  if (
    /参考素材|素材服务|参考图|参考视频|参考音频|素材报错|素材无法识别|素材无法访问|无法下载|failed\s+to\s+fetch.*?(?:image|video|audio|asset|media)|invalid[\s_-]+image|broken[\s_-]+image|\basset\b.*?(?:not\s+found|unavailable|unreadable|invalid|error|failed)/i.test(
      raw,
    )
  ) {
    return {
      code: 'ASSET_ERROR',
      base: '素材报错，请检查或更换素材后重试',
    };
  }

  if (
    /余额不足|额度不足|积分不足|欠费|insufficient[\s_-]*(?:quota|balance|credit)|quota[\s_-]*exceeded/i.test(
      raw,
    )
  ) {
    return {
      code: 'QUOTA_INSUFFICIENT',
      base: '账户余额或额度不足，请充值后重试',
    };
  }

  if (
    /模型已下线|模型不可用|模型未配置|无可用渠道|unsupported[\s_-]*model|model[\s_-]*not[\s_-]*found|no\s+available\s+channel/i.test(
      raw,
    )
  ) {
    return {
      code: 'MODEL_UNAVAILABLE',
      base: '当前模型暂不可用，请更换模型后重试',
    };
  }

  if (
    /invalid[\s_-]*parameter|invalid[\s_-]*request|参数错误|参数不合法|参数无效|resolution\s*现在只能是|duration\s+must\s+be|validation[\s_-]*error|必须为整数/i.test(
      raw,
    )
  ) {
    return {
      code: 'PARAM_INVALID',
      base: '请求参数不符合要求，请调整参数后重试',
    };
  }

  if (
    /\bHTTP\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|rate[\s_-]*limit|too\s+many\s+requests|限流|请求过于频繁|并发超限/i.test(
      raw,
    )
  ) {
    return {
      code: 'RATE_LIMITED',
      base: '请求过于频繁，请稍后重试',
    };
  }

  if (
    /超时|\btimeout\b|\btimed\s+out\b|deadline\s+exceeded|gateway\s+timeout|\bHTTP\s*504\b/i.test(
      raw,
    )
  ) {
    return {
      code: 'GENERATION_TIMEOUT',
      base: '生成超时，请重新提交',
    };
  }

  if (
    /归档(?:结果)?失败|保存结果失败|结果保存失败|上传结果失败|写入(?:结果|对象存储)失败|(?:archive|object\s+storage|\br2\b|\boss\b).*?(?:fail|error|失败)/i.test(
      raw,
    )
  ) {
    return {
      code: 'RESULT_SAVE_FAILED',
      base: '结果保存失败，请联系管理员处理',
    };
  }

  const httpMatch = raw.match(/\b(?:HTTP\s*|status(?:\s+code)?\s*[:=]?\s*)([45]\d{2})\b/i);
  if (httpMatch?.[1]) {
    return {
      code: `HTTP_${httpMatch[1]}`,
      base: '生成失败，请稍后重试',
    };
  }

  return {
    code: 'GENERATION_FAILED',
    base: '生成失败，请稍后重试',
  };
}

/** 将原始错误归类为非管理员可见的中文分类与稳定错误码，绝不泄露上游原文或内部字段。 */
export function formatUserVisibleRunError(
  rawError: string,
  options?: RunErrorFormatOptions,
): UserVisibleRunError {
  const raw = rawError.trim();
  const { code, base } = classifyUserVisibleRunError(raw, options);
  const suffix = billingSuffix(raw);
  return {
    code,
    message: `${base}（错误码：${code}）${suffix}`,
  };
}

/** 按查看者权限格式化 Run 错误：管理员保留脱敏后的完整诊断，非管理员仅返回分类与错误码。 */
export function formatRunErrorForViewer(
  rawError: string,
  detailedError: boolean,
  options?: RunErrorFormatOptions,
): string {
  if (detailedError) {
    return redactPublicRunErrorUrls(
      sanitizeExceptionForObservability(new Error(rawError)).message,
    ).slice(0, 2_000);
  }
  return formatUserVisibleRunError(rawError, options).message;
}
