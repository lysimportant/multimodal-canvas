import { describe, expect, it } from 'vitest';
import { formatRetentionCountdown, getAssetRetention } from './asset-retention';

describe('asset-retention helpers', () => {
  it('parses valid expiration metadata and ignores missing or invalid values', () => {
    expect(getAssetRetention(undefined)).toBeUndefined();
    expect(getAssetRetention({ generated: true })).toBeUndefined();
    expect(getAssetRetention({ expiresAt: 'not-a-date' })).toBeUndefined();

    const parsed = getAssetRetention({
      generatedAt: '2026-10-23T00:00:00.000Z',
      expiresAt: '2026-10-26T00:00:00.000Z',
      retentionHours: 72,
    });
    expect(parsed?.expiresAt.dateTime).toBe('2026-10-26T00:00:00.000Z');
    expect(parsed?.generatedAt?.dateTime).toBe('2026-10-23T00:00:00.000Z');
    expect(parsed?.retentionHours).toBe(72);
  });

  it('formats countdown text cleanly across days, hours, minutes, and expiration', () => {
    const now = Date.parse('2026-10-23T00:00:00.000Z');
    expect(formatRetentionCountdown(now - 1_000, now)).toBe('已过期');
    expect(formatRetentionCountdown(now + 30_000, now)).toBe('即将过期');
    expect(formatRetentionCountdown(now + 15 * 60_000, now)).toBe('15分钟后过期');
    expect(formatRetentionCountdown(now + 3 * 3_600_000, now)).toBe('3小时后过期');
    expect(formatRetentionCountdown(now + (3 * 3_600_000 + 25 * 60_000), now)).toBe(
      '3小时25分钟后过期',
    );
    expect(formatRetentionCountdown(now + 48 * 3_600_000, now)).toBe('2天后过期');
    expect(formatRetentionCountdown(now + 50 * 3_600_000, now)).toBe('2天2小时后过期');
  });
});
