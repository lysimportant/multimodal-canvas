import { formatCreditsDisplay } from '../navigation/UserCreditsBadge';

export type CanvasPriceUnit = 'yuan' | 'credits';

const yuanFormatter = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// 匹配明确标注为积分的单个金额或区间，保留斜线后的计费单位和其余原文。
const amount = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const spacing = String.raw`[^\S\r\n]*`;
const creditPrice = new RegExp(
  String.raw`(?<![\w.])(?<!\d,)(?<![¥￥]${spacing})(${amount})(?:(${spacing}[–—~～至到-]${spacing})(${amount}))?(${spacing})积分`,
  'g',
);

function formatYuan(credits: number): string {
  return yuanFormatter.format(Math.abs(credits) < 0.5 ? 0 : credits / 100);
}

export function formatCanvasBalance(credits: number, unit: CanvasPriceUnit): string {
  if (!Number.isFinite(credits)) return '';
  return unit === 'credits' ? `${formatCreditsDisplay(credits)} 积分` : `${formatYuan(credits)} 元`;
}

export function formatCanvasPrice(text: string, unit: CanvasPriceUnit): string {
  if (unit === 'credits') return text;
  return text.replace(
    creditPrice,
    (
      match: string,
      first: string,
      separator: string = '',
      last: string | undefined,
      gap: string,
    ) => {
      const minimum = Number(first.replaceAll(',', ''));
      if (!Number.isFinite(minimum)) return match;
      if (last === undefined) return `${formatYuan(minimum)}${gap}元`;
      const maximum = Number(last.replaceAll(',', ''));
      if (!Number.isFinite(maximum)) return match;
      return `${formatYuan(minimum)}${separator}${formatYuan(maximum)}${gap}元`;
    },
  );
}
