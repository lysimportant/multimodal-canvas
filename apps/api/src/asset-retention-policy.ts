import {
  GENERATED_ASSET_RETENTION_HOURS,
  GENERATED_ASSET_RETENTION_MS,
  isLegacyGeneratedAssetExpiry,
} from '@multimodal-canvas/domain';

export { GENERATED_ASSET_RETENTION_HOURS, GENERATED_ASSET_RETENTION_MS };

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

type GeneratedAssetRetentionInput = {
  metadata?: Record<string, unknown>;
  createdAt?: Date | string | number | null;
  ownerIsAdmin?: boolean;
};

/** 自定义到期时间优先，旧 72 小时默认记录按原生成时间延长至 21 天。 */
function resolveGeneratedAssetRetention(
  input: GeneratedAssetRetentionInput,
): { expiresAt: number; retentionHours?: number } | undefined {
  if (input.ownerIsAdmin) return undefined;
  if (!isGeneratedAsset(input.metadata)) return undefined;
  const explicit = asTimestamp(input.metadata?.expiresAt);
  const base = asTimestamp(input.metadata?.generatedAt) ?? asTimestamp(input.createdAt);
  const storedHours = input.metadata?.retentionHours;
  const isLegacyDefault =
    base !== undefined &&
    explicit !== undefined &&
    isLegacyGeneratedAssetExpiry(base, explicit, storedHours);
  if (explicit !== undefined && !isLegacyDefault) {
    const durationHours = base === undefined ? 0 : (explicit - base) / 3_600_000;
    const retentionHours =
      typeof storedHours === 'number' && Number.isFinite(storedHours) && storedHours > 0
        ? storedHours
        : durationHours > 0
          ? durationHours
          : undefined;
    return { expiresAt: explicit, retentionHours };
  }
  if (base === undefined) return undefined;
  return {
    expiresAt: base + GENERATED_ASSET_RETENTION_MS,
    retentionHours: GENERATED_ASSET_RETENTION_HOURS,
  };
}

/** 返回参与保留规则的生成资源过期时间戳（毫秒）。 */
export function resolveGeneratedAssetExpiresAt(
  input: GeneratedAssetRetentionInput,
): number | undefined {
  return resolveGeneratedAssetRetention(input)?.expiresAt;
}

/** 判断资源在指定时间点是否已达到自动清除条件。 */
export function isGeneratedAssetExpired(
  input: GeneratedAssetRetentionInput & { now?: number },
): boolean {
  const expiresAt = resolveGeneratedAssetExpiresAt(input);
  if (expiresAt === undefined) return false;
  return expiresAt <= (input.now ?? Date.now());
}

/**
 * 按所有者角色投影对外展示的过期元数据：
 * - 管理员：移除 expiresAt / retentionHours / expiredAt，永不展示过期提示。
 * - 非管理员生成资源：使用同一到期规则提供 expiresAt 和 retentionHours。
 */
export function projectAssetRetentionMetadata(
  input: GeneratedAssetRetentionInput,
): Record<string, unknown> | undefined {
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
  const retention = resolveGeneratedAssetRetention(input);
  if (retention === undefined) return metadata;
  return {
    ...(metadata ?? {}),
    expiresAt: new Date(retention.expiresAt).toISOString(),
    ...(retention.retentionHours === undefined ? {} : { retentionHours: retention.retentionHours }),
  };
}
