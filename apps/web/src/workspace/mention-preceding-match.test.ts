import { describe, expect, it } from 'vitest';
import {
  extractPrecedingMentionSegment,
  extractPrecedingRemoteQuery,
  scorePrecedingMentionMatch,
} from './mention-preceding-match';

describe('mention-preceding-match', () => {
  it('提取 @ 前紧贴片段，支持末尾空格并阻断换行、引用占位符与标点', () => {
    expect(extractPrecedingMentionSegment('苏念@', 2)).toBe('苏念');
    expect(extractPrecedingMentionSegment('苏念 @', 3)).toBe('苏念');
    expect(extractPrecedingMentionSegment('镜头推近苏念@', 6)).toBe('镜头推近苏念');
    expect(extractPrecedingMentionSegment('第一行苏念\n@', 6)).toBe('');
    expect(extractPrecedingMentionSegment('第一行苏念\n @', 7)).toBe('');
    expect(extractPrecedingMentionSegment('\uFFFC 和 \uFFFC @', 6)).toBe('');
    expect(extractPrecedingMentionSegment('00:05@', 5)).toBe('05');
    expect(extractPrecedingMentionSegment('看到，苏念@', 5)).toBe('苏念');
    expect(extractPrecedingMentionSegment('hero-v2@', 7)).toBe('hero-v2');
  });

  it('截断超长连续片段时保留末尾 16 个字符', () => {
    const long = '一二三四五六七八九十甲乙丙丁戊己庚辛';
    expect(extractPrecedingMentionSegment(`${long}@`, long.length)).toBe(long.slice(-16));
  });

  it('extractPrecedingRemoteQuery 正确处理短词、长中文句和短纯数字', () => {
    expect(extractPrecedingRemoteQuery('')).toBe('');
    expect(extractPrecedingRemoteQuery('苏')).toBe('');
    expect(extractPrecedingRemoteQuery('05')).toBe('');
    expect(extractPrecedingRemoteQuery('苏念')).toBe('苏念');
    expect(extractPrecedingRemoteQuery('餐桌与客厅角')).toBe('餐桌与客厅角');
    expect(extractPrecedingRemoteQuery('hero')).toBe('hero');
    expect(extractPrecedingRemoteQuery('画面镜头推近苏念')).toBe('苏念');
    expect(extractPrecedingRemoteQuery('scene-hero-02')).toBe('');
    expect(extractPrecedingRemoteQuery('character-hero')).toBe('hero');
    expect(extractPrecedingRemoteQuery('abcdefghijklmno')).toBe('');
  });

  it('对精确匹配、后缀匹配、前缀匹配和子串匹配按分档排序', () => {
    const exact = scorePrecedingMentionMatch(['玄关'], '玄关');
    const partial = scorePrecedingMentionMatch(['玄关走廊'], '玄关');
    const contains = scorePrecedingMentionMatch(['夜晚玄关图'], '玄关');
    expect(exact).toBeGreaterThan(partial);
    expect(partial).toBeGreaterThan(contains);
    expect(contains).toBeGreaterThan(0);

    const suffixExact = scorePrecedingMentionMatch(['苏念安'], '镜头推近苏念安');
    const prefixMatch = scorePrecedingMentionMatch(['苏念安'], '镜头推近苏念');
    const midMatch = scorePrecedingMentionMatch(['林苏念安'], '镜头推近苏念');
    expect(suffixExact).toBeGreaterThan(prefixMatch);
    expect(prefixMatch).toBeGreaterThan(midMatch);
    expect(midMatch).toBeGreaterThan(0);

    // 较短、更贴近的名称得分高于过长的模糊名称
    const closer = scorePrecedingMentionMatch(['苏念安'], '苏念');
    const longer = scorePrecedingMentionMatch(['苏念安校园日常换装三视图'], '苏念');
    expect(closer).toBeGreaterThan(longer);
  });

  it('过滤 1 字片段、纯两位数字以及英文单词内部误切', () => {
    expect(scorePrecedingMentionMatch(['苏念安'], '苏')).toBe(0);
    expect(scorePrecedingMentionMatch(['05号走廊'], '05')).toBe(0);
    expect(scorePrecedingMentionMatch(['robot'], 'hero')).toBe(0);
    expect(scorePrecedingMentionMatch(['hero-v2'], 'hero')).toBeGreaterThan(0);
    expect(scorePrecedingMentionMatch(['苏念安.png'], '苏念')).toBeGreaterThan(0);
  });

  it('主名称匹配较别名匹配有微弱加分', () => {
    const primary = scorePrecedingMentionMatch(['苏念安', '其他'], '苏念');
    const aliasOnly = scorePrecedingMentionMatch(['角色图', '苏念安'], '苏念');
    expect(primary).toBeGreaterThan(aliasOnly);
  });
});
