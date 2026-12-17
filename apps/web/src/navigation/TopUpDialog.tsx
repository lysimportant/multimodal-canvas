import { Alert, Button, Input, InputNumber, Modal, Spin, Tabs, message } from 'antd';
import { Coins, CreditCard, ExternalLink, RefreshCw, Ticket } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../auth-client';
import { formatCreditsDisplay } from './UserCreditsBadge';

type PayMethodItem = {
  name?: string;
  type?: string;
  color?: string;
  min_topup?: string | number;
};

type TopUpInfoResponse = {
  enable_online_topup?: boolean;
  enable_stripe_topup?: boolean;
  enable_creem_topup?: boolean;
  enable_waffo_topup?: boolean;
  enable_waffo_pancake_topup?: boolean;
  enable_redemption?: boolean;
  pay_methods?: PayMethodItem[];
  min_topup?: number;
  stripe_min_topup?: number;
  waffo_min_topup?: number;
  waffo_pancake_min_topup?: number;
  amount_options?: number[];
  topup_link?: string;
  console_topup_url?: string;
};

export type TopUpDialogProps = {
  open: boolean;
  credits?: number;
  creditsRefreshing?: boolean;
  onRefreshCredits?: () => void;
  onClose: () => void;
};

function resolvePayChannel(
  methodType: string,
): 'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo_pancake' {
  const normalized = methodType.trim().toLowerCase();
  if (normalized === 'stripe') return 'stripe';
  if (normalized === 'creem') return 'creem';
  if (normalized === 'waffo') return 'waffo';
  if (normalized === 'waffo_pancake' || normalized === 'waffo-pancake') return 'waffo_pancake';
  return 'epay';
}

function submitEpayForm(url: string, params: Record<string, unknown>) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = url;
  form.target = '_blank';
  form.style.display = 'none';
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = key;
    input.value = String(value);
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

/** 画布内直连 New API 的充值弹窗：支持在线充值与兑换码即时到账，无需先跳转后台。 */
export function TopUpDialog({
  open,
  credits,
  creditsRefreshing = false,
  onRefreshCredits,
  onClose,
}: TopUpDialogProps) {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [info, setInfo] = useState<TopUpInfoResponse | null>(null);

  const [amount, setAmount] = useState<number>(10);
  const [selectedMethod, setSelectedMethod] = useState<string>('');
  const [quotedMoney, setQuotedMoney] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [paying, setPaying] = useState(false);
  const [paymentPendingHint, setPaymentPendingHint] = useState(false);

  const [redemptionKey, setRedemptionKey] = useState('');
  const [redeeming, setRedeeming] = useState(false);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await apiFetch('/v1/account/newapi/topup/info', {
        headers: { accept: 'application/json' },
      });
      const payload = (await response.json().catch(() => ({}))) as TopUpInfoResponse & {
        error?: string;
        message?: string;
      };
      if (!response.ok) {
        throw new Error(payload.error || payload.message || '无法加载充值配置');
      }
      setInfo(payload);
      const min = Math.max(1, Number(payload.min_topup) || 1);
      const presets =
        Array.isArray(payload.amount_options) && payload.amount_options.length > 0
          ? payload.amount_options.filter((v) => Number.isFinite(v) && v >= min)
          : [10, 20, 50, 100, 200].filter((v) => v >= min);
      setAmount(presets[0] ?? min);
      const firstMethod = payload.pay_methods?.find((item) => item?.type)?.type ?? '';
      setSelectedMethod(firstMethod);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '无法加载充值配置');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setPaymentPendingHint(false);
      return;
    }
    void loadInfo();
  }, [open, loadInfo]);

  const payMethods = useMemo(
    () =>
      (info?.pay_methods ?? []).filter(
        (item): item is Required<Pick<PayMethodItem, 'type'>> & PayMethodItem =>
          Boolean(item?.type),
      ),
    [info?.pay_methods],
  );
  const hasOnlinePay =
    Boolean(
      info?.enable_online_topup ||
      info?.enable_stripe_topup ||
      info?.enable_creem_topup ||
      info?.enable_waffo_topup ||
      info?.enable_waffo_pancake_topup,
    ) && payMethods.length > 0;
  const hasRedemption = info?.enable_redemption !== false;
  const minAmount = Math.max(1, Number(info?.min_topup) || 1);
  const amountPresets = useMemo(() => {
    const raw =
      Array.isArray(info?.amount_options) && info.amount_options.length > 0
        ? info.amount_options
        : [10, 20, 50, 100, 200];
    return raw.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= minAmount);
  }, [info?.amount_options, minAmount]);

  useEffect(() => {
    if (
      !open ||
      !hasOnlinePay ||
      !selectedMethod ||
      !Number.isFinite(amount) ||
      amount < minAmount
    ) {
      setQuotedMoney(null);
      return;
    }
    const channel = resolvePayChannel(selectedMethod);
    if (channel === 'creem') {
      setQuotedMoney(null);
      return;
    }
    let cancelled = false;
    setQuoting(true);
    const timer = window.setTimeout(() => {
      void apiFetch('/v1/account/newapi/topup/amount', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ channel, amount, payment_method: selectedMethod }),
      })
        .then(async (response) => {
          const payload = (await response.json().catch(() => ({}))) as {
            data?: unknown;
            amount?: unknown;
          };
          if (!response.ok || cancelled) return;
          const rawVal = payload.data ?? payload.amount;
          if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
            setQuotedMoney(rawVal.toFixed(2));
          } else if (typeof rawVal === 'string' && rawVal.trim()) {
            setQuotedMoney(rawVal.trim());
          } else {
            setQuotedMoney(null);
          }
        })
        .catch(() => {
          if (!cancelled) setQuotedMoney(null);
        })
        .finally(() => {
          if (!cancelled) setQuoting(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, hasOnlinePay, selectedMethod, amount, minAmount]);

  const handlePay = async () => {
    if (!selectedMethod) {
      message.warning('请选择支付方式');
      return;
    }
    if (!Number.isFinite(amount) || amount < minAmount) {
      message.warning(`充值金额不能小于 ${minAmount}`);
      return;
    }
    setPaying(true);
    try {
      const channel = resolvePayChannel(selectedMethod);
      const response = await apiFetch('/v1/account/newapi/topup/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          channel,
          amount,
          payment_method: selectedMethod,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        url?: string;
        data?: unknown;
        error?: string;
        message?: string;
      };
      if (!response.ok) {
        throw new Error(payload.error || payload.message || '发起支付失败');
      }
      if (
        channel === 'epay' &&
        typeof payload.url === 'string' &&
        payload.url &&
        payload.data &&
        typeof payload.data === 'object' &&
        !Array.isArray(payload.data)
      ) {
        submitEpayForm(payload.url, payload.data as Record<string, unknown>);
        setPaymentPendingHint(true);
        message.success('已在新标签页打开支付收银台');
        return;
      }
      const dataObj =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : undefined;
      const checkoutUrl =
        (typeof payload.url === 'string' && payload.url) ||
        (typeof dataObj?.pay_link === 'string' && dataObj.pay_link) ||
        (typeof dataObj?.checkout_url === 'string' && dataObj.checkout_url) ||
        (typeof dataObj?.url === 'string' && dataObj.url) ||
        '';
      if (checkoutUrl) {
        window.open(checkoutUrl, '_blank', 'noopener,noreferrer');
        setPaymentPendingHint(true);
        message.success('已在新标签页打开支付收银台');
        return;
      }
      throw new Error('支付通道未返回有效的收银台地址');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '发起支付失败');
    } finally {
      setPaying(false);
    }
  };

  const handleRedeem = async () => {
    const trimmed = redemptionKey.trim();
    if (!trimmed) {
      message.warning('请输入兑换码');
      return;
    }
    setRedeeming(true);
    try {
      const response = await apiFetch('/v1/account/newapi/topup/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ key: trimmed }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
      };
      if (!response.ok) {
        throw new Error(payload.error || payload.message || '兑换失败，请检查兑换码');
      }
      setRedemptionKey('');
      message.success('兑换成功，积分已更新');
      onRefreshCredits?.();
    } catch (error) {
      message.error(error instanceof Error ? error.message : '兑换失败');
    } finally {
      setRedeeming(false);
    }
  };

  const externalTopUpUrl =
    (typeof info?.topup_link === 'string' && info.topup_link.trim()) ||
    (typeof info?.console_topup_url === 'string' && info.console_topup_url.trim()) ||
    '';

  const tabItems = [
    ...(hasOnlinePay
      ? [
          {
            key: 'online',
            label: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <CreditCard size={14} aria-hidden="true" />
                在线充值
              </span>
            ),
            children: (
              <div style={{ display: 'grid', gap: 14, paddingTop: 4 }}>
                <div>
                  <div style={{ fontSize: 12, color: 'var(--mc-text-muted)', marginBottom: 8 }}>
                    选择充值金额
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                    {amountPresets.map((preset) => (
                      <Button
                        key={preset}
                        size="small"
                        type={amount === preset ? 'primary' : 'default'}
                        onClick={() => setAmount(preset)}
                      >
                        {preset}
                      </Button>
                    ))}
                  </div>
                  <InputNumber
                    style={{ width: '100%' }}
                    min={minAmount}
                    step={1}
                    precision={0}
                    value={amount}
                    onChange={(value) => {
                      if (typeof value === 'number' && Number.isFinite(value)) setAmount(value);
                    }}
                    placeholder={`自定义金额（最低 ${minAmount}）`}
                  />
                </div>
                <div>
                  <div style={{ fontSize: 12, color: 'var(--mc-text-muted)', marginBottom: 8 }}>
                    支付方式
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {payMethods.map((method) => (
                      <Button
                        key={method.type}
                        type={selectedMethod === method.type ? 'primary' : 'default'}
                        onClick={() => setSelectedMethod(method.type)}
                      >
                        {method.name || method.type}
                      </Button>
                    ))}
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--mc-surface-muted, #f4f7f6)',
                  }}
                >
                  <span style={{ fontSize: 13, color: 'var(--mc-text-muted)' }}>预计实付</span>
                  <strong style={{ fontSize: 16 }}>
                    {quoting ? '计算中…' : quotedMoney ? `¥ ${quotedMoney}` : `¥ ${amount}`}
                  </strong>
                </div>
                {paymentPendingHint && (
                  <Alert
                    type="info"
                    showIcon
                    message="已在新标签页打开收银台，完成支付后点击上方「刷新积分」即可同步余额。"
                  />
                )}
                <Button
                  type="primary"
                  size="large"
                  block
                  loading={paying}
                  onClick={() => void handlePay()}
                >
                  立即支付
                </Button>
              </div>
            ),
          },
        ]
      : []),
    ...(hasRedemption
      ? [
          {
            key: 'redeem',
            label: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Ticket size={14} aria-hidden="true" />
                兑换码充值
              </span>
            ),
            children: (
              <div style={{ display: 'grid', gap: 12, paddingTop: 4 }}>
                <Input
                  size="large"
                  value={redemptionKey}
                  onChange={(event) => setRedemptionKey(event.target.value)}
                  placeholder="请输入兑换码"
                  onPressEnter={() => void handleRedeem()}
                  allowClear
                />
                <Button
                  type="primary"
                  size="large"
                  block
                  loading={redeeming}
                  onClick={() => void handleRedeem()}
                >
                  立即兑换
                </Button>
              </div>
            ),
          },
        ]
      : []),
  ];

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      title="积分充值"
      width={460}
      destroyOnHidden
    >
      <div style={{ display: 'grid', gap: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--mc-surface-muted, #f0f5f2)',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <Coins size={16} aria-hidden="true" />
            当前余额：
            {typeof credits === 'number' && Number.isFinite(credits)
              ? `${formatCreditsDisplay(credits)} 积分`
              : '--'}
          </span>
          {onRefreshCredits && (
            <Button
              size="small"
              icon={<RefreshCw size={13} aria-hidden="true" />}
              loading={creditsRefreshing}
              onClick={onRefreshCredits}
            >
              刷新积分
            </Button>
          )}
        </div>

        {loading ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '28px 0' }}>
            <Spin />
          </div>
        ) : loadError ? (
          <Alert
            type="error"
            showIcon
            message={loadError}
            action={
              <Button size="small" onClick={() => void loadInfo()}>
                重试
              </Button>
            }
          />
        ) : tabItems.length > 0 ? (
          <Tabs items={tabItems} />
        ) : (
          <Alert type="warning" showIcon message="上游 New API 暂未开启在线支付或兑换码功能。" />
        )}

        {externalTopUpUrl && (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              type="link"
              size="small"
              icon={<ExternalLink size={13} aria-hidden="true" />}
              onClick={() => window.open(externalTopUpUrl, '_blank', 'noopener,noreferrer')}
            >
              前往 New API 完整充值页
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
