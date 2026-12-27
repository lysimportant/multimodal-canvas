import { Tooltip } from 'antd';
import { Coins } from 'lucide-react';
import './user-credits-badge.css';

export type UserCreditsBadgeProps = {
  credits?: number;
  className?: string;
  showTooltip?: boolean;
};

const creditNumberFormatter = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 0,
});

/** 上游已按 1 元 = 100 积分换算；仅四舍五入为整数，并兼容旧 API 的小数积分。 */
export function formatCreditsDisplay(credits: number): string {
  const rounded = Math.round(credits);
  return creditNumberFormatter.format(rounded === 0 ? 0 : rounded);
}

/** 以只读状态显示最新的剩余积分。 */
export function UserCreditsBadge({
  credits,
  className = '',
  showTooltip = true,
}: UserCreditsBadgeProps) {
  if (typeof credits !== 'number' || !Number.isFinite(credits)) {
    return null;
  }
  const formatted = formatCreditsDisplay(credits);
  const badge = (
    <span
      className={['mc-user-credits-badge', className].filter(Boolean).join(' ')}
      role="status"
      aria-label="当前积分"
      aria-atomic="true"
    >
      <Coins size={14} aria-hidden="true" />
      <span className="mc-user-credits-value">{formatted} 积分</span>
    </span>
  );
  if (!showTooltip) return badge;
  return (
    <Tooltip title="当前积分" placement="bottom">
      <span className="mc-user-credits-tooltip-anchor">{badge}</span>
    </Tooltip>
  );
}
