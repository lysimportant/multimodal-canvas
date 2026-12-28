import { ArrowLeftRight, Coins } from 'lucide-react';
import { useWorkspacePreferences } from '../state/workspace-preferences';
import { formatCanvasBalance } from './canvas-price-display';
import '../navigation/user-credits-badge.css';

/** 仅切换画布的显示单位，余额与价格始终来自上游积分。 */
export function CanvasBalance({ credits, onToggle }: { credits: number; onToggle: () => void }) {
  const unit = useWorkspacePreferences((state) => state.canvasPriceUnit);
  const setUnit = useWorkspacePreferences((state) => state.setCanvasPriceUnit);
  const next = unit === 'yuan' ? 'credits' : 'yuan';
  const action = next === 'credits' ? '切换为积分' : '切换为元';
  const balance = formatCanvasBalance(credits, unit);
  return (
    <button
      type="button"
      className="mc-user-credits-badge canvas-balance"
      title={`余额和模型价格${action}（1 元 = 100 积分）`}
      aria-label={`余额 ${balance}，${action}`}
      onClick={() => {
        onToggle();
        setUnit(next);
      }}
    >
      <Coins size={14} aria-hidden="true" />
      <span
        className="mc-user-credits-value"
        role="status"
        aria-label={unit === 'yuan' ? '当前余额' : '当前积分'}
        aria-atomic="true"
      >
        {balance}
      </span>
      <ArrowLeftRight size={12} aria-hidden="true" />
    </button>
  );
}
