/** 频次偏好只保存冻结资源身份与计数，不缓存资源元数据。 */
type UsageRecord = { count: number; lastUsedAt: number };

const USAGE_STORAGE_LIMIT = 128;

export function mentionUsageKey(userId: string, projectId: string): string {
  return `multimodal-canvas:mention-usage:v1:${JSON.stringify([userId, projectId])}`;
}

export function readMentionUsage(key: string): Map<string, UsageRecord> {
  const usage = new Map<string, UsageRecord>();
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    if (Array.isArray(stored)) {
      for (const entry of stored.slice(0, USAGE_STORAGE_LIMIT)) {
        if (!Array.isArray(entry)) continue;
        const [identity, count, lastUsedAt] = entry;
        if (
          typeof identity === 'string' &&
          Number.isSafeInteger(count) &&
          count > 0 &&
          Number.isSafeInteger(lastUsedAt) &&
          lastUsedAt >= 0
        ) {
          usage.set(identity, { count, lastUsedAt });
        }
      }
    }
  } catch {
    // 频次不可读时仍可照常引用资源。
  }
  return usage;
}

function compareUsage(left: UsageRecord, right: UsageRecord): number {
  return right.count - left.count || right.lastUsedAt - left.lastUsedAt;
}

export function recordMentionUsage(key: string, identity: string): void {
  const usage = readMentionUsage(key);
  const count = Math.min((usage.get(identity)?.count ?? 0) + 1, Number.MAX_SAFE_INTEGER);
  usage.set(identity, { count, lastUsedAt: Date.now() });
  const records = [...usage.entries()]
    .sort(([, left], [, right]) => right.lastUsedAt - left.lastUsedAt)
    .slice(0, USAGE_STORAGE_LIMIT)
    .map(([entry, record]) => [entry, record.count, record.lastUsedAt]);
  try {
    window.localStorage.setItem(key, JSON.stringify(records));
  } catch {
    // 存储受限时只省略频次，不影响已完成的引用插入。
  }
}

export function rankFrequentMentions<T extends { key: string }>(
  candidates: Iterable<T>,
  usage: ReadonlyMap<string, UsageRecord>,
  limit: number,
): T[] {
  const ranked: Array<{ candidate: T; usage: UsageRecord }> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.key)) continue;
    const record = usage.get(candidate.key);
    if (!record) continue;
    seen.add(candidate.key);
    ranked.push({ candidate, usage: record });
  }
  return ranked
    .sort((left, right) => compareUsage(left.usage, right.usage))
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}
