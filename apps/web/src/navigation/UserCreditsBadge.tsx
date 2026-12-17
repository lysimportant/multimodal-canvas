import { Tooltip } from 'antd';
import { Coins } from 'lucide-react';
import './user-credits-badge.css';

export type UserCreditsBadgeProps = {
  credits?: number;
  refreshing?: boolean;
  onRefresh?: () => void;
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

/** 展示当前登录用户的实时剩余积分，支持点击手动刷新。 */
export function UserCreditsBadge({
  credits,
  refreshing = false,
  onRefresh,
  className = '',
  showTooltip = true,
}: UserCreditsBadgeProps) {
  if (typeof credits !== 'number' || !Number.isFinite(credits)) {
    return null;
  }
  const formatted = formatCreditsDisplay(credits);
  const tooltipTitle = onRefresh ? '当前积分，点击刷新' : '当前积分';
  const button = (
    <button
      type="button"
      className={['mc-user-credits-badge', refreshing ? 'is-refreshing' : '', className]
        .filter(Boolean)
        .join(' ')}
      aria-label={`当前积分 ${formatted} 积分${onRefresh ? '，点击刷新' : ''}`}
      title={showTooltip ? undefined : tooltipTitle}
      aria-busy={refreshing || undefined}
      disabled={!onRefresh || refreshing}
      onClick={onRefresh}
    >
      <Coins size={14} aria-hidden="true" />
      <span className="mc-user-credits-value">{formatted} 积分</span>
    </button>
  );
  if (!showTooltip) return button;
  return (
    <Tooltip title={tooltipTitle} placement="bottom">
      <span className="mc-user-credits-tooltip-anchor">{button}</span>
    </Tooltip>
  );
}
