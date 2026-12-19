/** 非管理员生成资源的保留时长（小时）。 */
export const GENERATED_ASSET_RETENTION_HOURS = 72;

/** 非管理员生成资源的保留时长（毫秒）。 */
export const GENERATED_ASSET_RETENTION_MS = GENERATED_ASSET_RETENTION_HOURS * 60 * 60 * 1000;

/** 一次到期生成资源清理的结果。 */
export type AssetExpirationResult = { deleted: number; failed: number };

function asTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** 仅显式标记 `generated: true` 的生成资源参与过期规则；上传与普通历史资源不自动清除。 */
export function isGeneratedAsset(metadata?: Record<string, unknown>): boolean {
  return metadata?.generated === true;
}

/**
 * 计算生成资源的过期时间戳（毫秒）：
 * - 管理员资源或非生成资源返回 `undefined`（永不过期）。
 * - 优先使用 metadata.expiresAt，其次使用 metadata.generatedAt 或 createdAt + 72h。
 */
export function resolveGeneratedAssetExpiresAt(input: {
  metadata?: Record<string, unknown>;
  createdAt?: Date | string | number | null;
  ownerIsAdmin?: boolean;
}): number | undefined {
  if (input.ownerIsAdmin) return undefined;
  if (!isGeneratedAsset(input.metadata)) return undefined;
  const explicit = asTimestamp(input.metadata?.expiresAt);
  if (explicit !== undefined) return explicit;
  const base = asTimestamp(input.metadata?.generatedAt) ?? asTimestamp(input.createdAt);
  if (base === undefined) return undefined;
  return base + GENERATED_ASSET_RETENTION_MS;
}

/** 判断资源在指定时间点是否已达到自动清除条件。 */
export function isGeneratedAssetExpired(input: {
  metadata?: Record<string, unknown>;
  createdAt?: Date | string | number | null;
  ownerIsAdmin?: boolean;
  now?: number;
}): boolean {
  const expiresAt = resolveGeneratedAssetExpiresAt(input);
  if (expiresAt === undefined) return false;
  return expiresAt <= (input.now ?? Date.now());
}

/**
 * 按所有者角色投影对外展示的过期元数据：
 * - 管理员：移除 expiresAt / retentionHours / expiredAt，永不展示过期提示。
 * - 非管理员生成资源：补齐 expiresAt 与 retentionHours=72，供节点底部及悬浮卡片展示。
 */
export function projectAssetRetentionMetadata(input: {
  metadata?: Record<string, unknown>;
  createdAt?: Date | string | number | null;
  ownerIsAdmin?: boolean;
}): Record<string, unknown> | undefined {
  const { metadata, ownerIsAdmin } = input;
  if (ownerIsAdmin) {
    if (!metadata) return undefined;
    if (
      !('expiresAt' in metadata) &&
      !('retentionHours' in metadata) &&
      !('expiredAt' in metadata)
    ) {
      return metadata;
    }
    const next = { ...metadata };
    delete next.expiresAt;
    delete next.retentionHours;
    delete next.expiredAt;
    return Object.keys(next).length > 0 ? next : undefined;
  }
  const expiresAt = resolveGeneratedAssetExpiresAt(input);
  if (expiresAt === undefined) return metadata;
  return {
    ...(metadata ?? {}),
    expiresAt: new Date(expiresAt).toISOString(),
    retentionHours: GENERATED_ASSET_RETENTION_HOURS,
  };
}
