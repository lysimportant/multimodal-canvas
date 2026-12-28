import { createContext, useEffect, useState } from 'react';
import {
  GENERATED_ASSET_RETENTION_HOURS,
  GENERATED_ASSET_RETENTION_MS,
  isLegacyGeneratedAssetExpiry,
  type Asset,
} from '@multimodal-canvas/domain';
import { serverClockNow } from '../server-clock';

/** 在画布节点内共享已知资源元数据（尺寸、来源、过期时间、视频输入摘要等）。 */
export const AssetRetentionContext = createContext<ReadonlyMap<string, Asset>>(new Map());

export interface RetentionTimestamp {
  timestamp: number;
  dateTime: string;
  label: string;
}

export interface AssetRetentionInfo {
  expiresAt: RetentionTimestamp;
  generatedAt?: RetentionTimestamp;
  retentionHours?: number;
}

const dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function parseRetentionTimestamp(value: unknown): RetentionTimestamp | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  return {
    timestamp,
    dateTime: date.toISOString(),
    label: dateTimeFormatter.format(date),
  };
}

/**
 * 读取资源的自动过期元数据。
 * 仅非管理员生成的资源会由服务端返回 `metadata.expiresAt`；管理员与上传资源返回 `undefined`。
 */
export function getAssetRetention(
  metadata?: Record<string, unknown>,
): AssetRetentionInfo | undefined {
  if (!metadata) return undefined;
  const expiresAt = parseRetentionTimestamp(metadata.expiresAt);
  if (!expiresAt) return undefined;
  const generatedAt = parseRetentionTimestamp(metadata.generatedAt);
  // 历史画布和运行快照可能内嵌归档时的旧期限，展示时与 API 同步，避免改写原记录。
  if (
    metadata.generated === true &&
    generatedAt &&
    isLegacyGeneratedAssetExpiry(
      generatedAt.timestamp,
      expiresAt.timestamp,
      metadata.retentionHours,
    )
  ) {
    const deadline = new Date(generatedAt.timestamp + GENERATED_ASSET_RETENTION_MS);
    return {
      generatedAt,
      expiresAt: {
        timestamp: deadline.getTime(),
        dateTime: deadline.toISOString(),
        label: dateTimeFormatter.format(deadline),
      },
      retentionHours: GENERATED_ASSET_RETENTION_HOURS,
    };
  }
  const retentionHours =
    typeof metadata.retentionHours === 'number' &&
    Number.isFinite(metadata.retentionHours) &&
    metadata.retentionHours > 0
      ? metadata.retentionHours
      : undefined;
  return { expiresAt, generatedAt, retentionHours };
}

/** 将标准保留期显示为天，保留历史和自定义的小时数。 */
export function formatRetentionDuration(retentionHours = GENERATED_ASSET_RETENTION_HOURS): string {
  return retentionHours === GENERATED_ASSET_RETENTION_HOURS
    ? `${retentionHours / 24} 天`
    : `${retentionHours} 小时`;
}

/** 将剩余过期时间格式化为简短中文倒计时文案。 */
export function formatRetentionCountdown(expiresAtMs: number, nowMs: number): string {
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return '已过期';
  if (remainingMs < 60_000) return '即将过期';
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}分钟后过期`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}小时${minutes}分钟后过期` : `${totalHours}小时后过期`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}天${hours}小时后过期` : `${days}天后过期`;
}

/**
 * 订阅资源过期倒计时时钟（基于服务端校时）。
 * - 未提供 `nextExpiry` 时不挂载定时器。
 * - 剩余 >1 小时按 60s 刷新；<=1 小时按 15s 刷新；到达过期时刻立即触发一次更新。
 */
export function useAssetExpiryClock(nextExpiry?: number): number {
  const [now, setNow] = useState(() => serverClockNow());

  useEffect(() => {
    if (nextExpiry === undefined || !Number.isFinite(nextExpiry)) return;
    setNow(serverClockNow());
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const schedule = () => {
      if (disposed) return;
      const current = serverClockNow();
      setNow(current);
      const remaining = nextExpiry - current;
      if (remaining <= 0) return;
      const step = remaining <= 3_600_000 ? 15_000 : 60_000;
      const delay = Math.min(remaining, step);
      timerId = setTimeout(schedule, Math.max(250, delay));
    };

    const remaining = nextExpiry - serverClockNow();
    if (remaining > 0) {
      const step = remaining <= 3_600_000 ? 15_000 : 60_000;
      timerId = setTimeout(schedule, Math.max(250, Math.min(remaining, step)));
    }

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (timerId !== undefined) clearTimeout(timerId);
      schedule();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      if (timerId !== undefined) clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [nextExpiry]);

  return now;
}
