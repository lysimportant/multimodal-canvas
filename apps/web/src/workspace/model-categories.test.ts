import { describe, expect, it } from 'vitest';
import {
  RECOMMENDED_CATEGORY_LABEL,
  classifyVideoModelCategory,
  formatModelLatency,
  formatModelSuccessRate,
  modelSuccessRateTone,
  resolveModelCategories,
  sortCategoryLabels,
} from './model-categories';

describe('model-categories', () => {
  it('classifies video models into series groups with brand families before version numbers', () => {
    const cases: Array<[string, string]> = [
      ['wan2.6-t2v', 'Wan 组'],
      ['wan3.0-video', 'Wan 组'],
      ['happywan-fixed', 'Wan 组'],
      ['新SD2.6-flash', '2.6 组'],
      ['Seedance 2.6 冲量版', '2.6 组'],
      ['seedance-2.5-official', '2.5 组'],
      ['sd-2.5-fullblood-line1', '2.5 组'],
      ['按条seadanco2.5-1080', '2.5 组'],
      ['T4-seedance-2.5', '2.5 组'],
      ['seedance-2.0-fast', '2.0 组'],
      ['kling-45-reference-480p', 'Kling 组'],
      ['MiniMax-H3', '海螺组'],
      ['sora-2-pro', 'Sora 组'],
      ['veo-3.1-fast', 'Veo 组'],
      ['grok-imagine-video', 'Grok 组'],
      ['vidu-q2-pro', 'Vidu 组'],
      ['jimeng-video-3.0', '即梦组'],
      ['视频超分', '视频超分'],
      ['mystery-custom-video', '其他视频'],
    ];
    for (const [id, expected] of cases) {
      expect(classifyVideoModelCategory({ id, name: id }), id).toBe(expected);
    }
  });

  it('adds recommended models to both 推荐组 and their own series group', () => {
    expect(
      resolveModelCategories(
        {
          id: 'T4-seedance-2.5',
          name: 'T4-seedance-2.5',
          mediaTypes: ['video'],
          recommended: true,
        },
        'video',
      ),
    ).toEqual([RECOMMENDED_CATEGORY_LABEL, '2.5 组']);

    expect(
      resolveModelCategories(
        {
          id: 'custom-image',
          name: 'custom-image',
          mediaTypes: ['image'],
          group: '图片分组',
        },
        'image',
      ),
    ).toEqual(['图片分组']);
  });

  it('sorts categories with 推荐组 first, known video series next, custom groups after, and 其他 last', () => {
    expect(
      sortCategoryLabels(['其他视频', '自定义组', 'Wan 组', '2.5 组', '推荐组', '2.6 组']),
    ).toEqual(['推荐组', '2.6 组', '2.5 组', 'Wan 组', '自定义组', '其他视频']);
  });

  it('formats success rate, latency, and health tone', () => {
    expect(formatModelSuccessRate(95.24)).toBe('95.2%');
    expect(formatModelSuccessRate(100)).toBe('100%');
    expect(formatModelLatency(68000)).toBe('1m8s');
    expect(formatModelLatency(45000)).toBe('45s');
    expect(formatModelLatency(450)).toBe('450ms');
    expect(modelSuccessRateTone(95)).toBe('is-healthy');
    expect(modelSuccessRateTone(82)).toBe('is-warn');
    expect(modelSuccessRateTone(42)).toBe('is-danger');
  });
});
