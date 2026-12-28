import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  mentionUsageKey,
  rankFrequentMentions,
  readMentionUsage,
  recordMentionUsage,
} from './resource-mention-usage';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('常用引用频次', () => {
  it('优先用量，再用最近选择时间排名，保持精确版本且只保留首个来源', () => {
    const scope = mentionUsageKey('user', 'project');
    const first = { key: '["asset",1]', source: '画布' };
    const second = { key: '["asset",2]', source: '画布' };
    const third = { key: '["other",7]', source: '目录' };
    const neverSelected = { key: '["asset",3]', source: '目录' };
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(2)
      .mockReturnValueOnce(3)
      .mockReturnValueOnce(4);
    recordMentionUsage(scope, first.key);
    recordMentionUsage(scope, first.key);
    recordMentionUsage(scope, second.key);
    recordMentionUsage(scope, third.key);

    expect(
      rankFrequentMentions(
        [neverSelected, third, first, { ...first, source: '目录' }, second],
        readMentionUsage(scope),
        3,
      ),
    ).toEqual([first, third, second]);
    expect(rankFrequentMentions([first, second, third], readMentionUsage(scope), 2)).toEqual([
      first,
      third,
    ]);
  });

  it('账户和项目组合无拼接冲突，损坏的偏好不影响下一次选择', () => {
    const scope = mentionUsageKey('user:part', 'project');
    localStorage.setItem(scope, 'bad json');
    expect(readMentionUsage(scope).size).toBe(0);
    const identity = '["asset",1]';
    recordMentionUsage(scope, identity);
    expect(readMentionUsage(scope).get(identity)?.count).toBe(1);
    expect(readMentionUsage(mentionUsageKey('user', 'part:project')).size).toBe(0);
  });
});
