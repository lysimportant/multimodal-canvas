import { defaultResourceDisplayName } from '@multimodal-canvas/domain';

const TRAILING_HORIZONTAL_SPACE_RE = /[ \t\u00A0]+$/;
const STOP_CHAR_RE =
  /[\s\uFFFC@,，.。!！?？;；:：、()（）[\]【】{}「」『』<>《》"'“”‘’/\\|·•—–~=+*#]/;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const TRAILING_TWO_HAN_RE = /\p{Script=Han}{2}$/u;
const PURE_DIGITS_RE = /^\d+$/;
const SHORT_DIGITS_RE = /^\d{1,2}$/;

const MAX_PRECEDING_SEGMENT_LENGTH = 16;
const PRIMARY_NAME_BONUS = 5;

/**
 * 从 `@` 之前的文本中提取紧贴的候选名称片段。
 *
 * 仅忽略末尾水平空白（支持 `苏念@` 与 `苏念 @`），不跨换行，
 * 遇到空白、内联引用占位符 `\uFFFC`、`@` 或常见中英文标点即停止。
 */
export function extractPrecedingMentionSegment(text: string, triggerStart: number): string {
  const before = text.slice(0, Math.max(0, triggerStart)).replace(TRAILING_HORIZONTAL_SPACE_RE, '');
  if (!before) return '';
  let start = before.length;
  while (start > 0 && !STOP_CHAR_RE.test(before[start - 1]!)) {
    start -= 1;
  }
  const segment = before.slice(start);
  if (!segment) return '';
  return segment.length > MAX_PRECEDING_SEGMENT_LENGTH
    ? segment.slice(-MAX_PRECEDING_SEGMENT_LENGTH)
    : segment;
}

/**
 * 生成用于无显式搜索词时补发远程项目检索的前文查询词。
 *
 * 短词直接检索；长中文连续片段取末尾两个汉字（如 `画面镜头推近苏念` -> `苏念`）；
 * 过短或纯 1–2 位数字（如时间码 `00:05`）返回空字符串以避免无效请求。
 */
export function extractPrecedingRemoteQuery(segment: string): string {
  const trimmed = segment.trim();
  if (trimmed.length < 2 || SHORT_DIGITS_RE.test(trimmed)) return '';
  if (trimmed.length <= 6) return trimmed;
  if (TRAILING_TWO_HAN_RE.test(trimmed)) return trimmed.slice(-2);
  const parts = trimmed.split(/[-_]+/).filter(Boolean);
  const lastPart = parts[parts.length - 1] ?? '';
  if (lastPart.length >= 2 && lastPart.length <= 12 && !PURE_DIGITS_RE.test(lastPart)) {
    return lastPart;
  }
  return '';
}

/**
 * 计算候选资源名称与 `@` 前文片段的匹配分值；0 表示不匹配。
 *
 * 分档：
 * - Tier 4（4000+）：完全相等（如 `玄关` -> `玄关`）
 * - Tier 3（3000+）：精确后缀命中（如 `镜头推近苏念安` -> `苏念安`）
 * - Tier 2（2000+）：后缀前缀命中（如 `苏念` / `镜头推近苏念` -> `苏念安`）
 * - Tier 1（1000+）：后缀子串命中（如 `念安` -> `苏念安`、`客厅` -> `餐桌与客厅角`）
 */
export function scorePrecedingMentionMatch(
  labels: readonly string[],
  precedingSegment: string,
): number {
  const seg = precedingSegment.trim().toLocaleLowerCase();
  if (seg.length < 2 || SHORT_DIGITS_RE.test(seg)) return 0;

  const suffixes = buildPrecedingSuffixes(seg);
  const candidates = expandLabelCandidates(labels);
  let bestScore = 0;

  for (const candidate of candidates) {
    const label = candidate.text;
    const bonus = candidate.isPrimary ? PRIMARY_NAME_BONUS : 0;
    let score = 0;

    if (label === seg) {
      score = 4000 + Math.min(label.length, 20) * 20 + bonus;
    } else if (label.length >= 2 && !SHORT_DIGITS_RE.test(label) && seg.endsWith(label)) {
      score = 3000 + Math.min(label.length, 20) * 20 + bonus;
    } else {
      for (const suffix of suffixes) {
        if (label.startsWith(suffix)) {
          score =
            2000 +
            Math.min(suffix.length, 20) * 20 -
            Math.min(label.length - suffix.length, 40) +
            bonus;
          break;
        }
      }
      if (score === 0) {
        for (const suffix of suffixes) {
          if (label.includes(suffix)) {
            score =
              1000 +
              Math.min(suffix.length, 20) * 20 -
              Math.min(label.length - suffix.length, 40) +
              bonus;
            break;
          }
        }
      }
    }

    if (score > bestScore) bestScore = score;
  }

  return bestScore;
}

/** 从长到短构造有效后缀，避免在英文词中间切出无意义碎片。 */
function buildPrecedingSuffixes(seg: string): string[] {
  const suffixes: string[] = [];
  for (let i = 0; i <= seg.length - 2; i += 1) {
    const ch = seg[i]!;
    const prev = i > 0 ? seg[i - 1]! : '';
    const isBoundary =
      i === 0 || HAN_CHAR_RE.test(ch) || prev === '-' || prev === '_' || HAN_CHAR_RE.test(prev);
    if (!isBoundary) continue;
    const suffix = seg.slice(i);
    if (i > 0 && PURE_DIGITS_RE.test(suffix)) continue;
    suffixes.push(suffix);
  }
  return suffixes;
}

/** 展开候选名称及其去扩展名后的显示名，首项标记为主名称以获微弱加分。 */
function expandLabelCandidates(
  labels: readonly string[],
): Array<{ text: string; isPrimary: boolean }> {
  const seen = new Map<string, boolean>();
  const add = (raw: string, isPrimary: boolean) => {
    const normalized = raw.trim().toLocaleLowerCase();
    if (normalized.length < 2) return;
    const existing = seen.get(normalized);
    if (existing === undefined || (isPrimary && !existing)) {
      seen.set(normalized, isPrimary);
    }
  };

  labels.forEach((raw, index) => {
    const isPrimary = index === 0;
    add(raw, isPrimary);
    const stem = defaultResourceDisplayName(raw);
    if (stem !== raw) add(stem, isPrimary);
  });

  return [...seen.entries()].map(([text, isPrimary]) => ({ text, isPrimary }));
}
