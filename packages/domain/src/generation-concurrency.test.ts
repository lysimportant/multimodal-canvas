import { describe, expect, it } from 'vitest';
import * as domain from './index';

describe('批量生成不依赖队列并发配置', () => {
  it('不再导出已下线的全局并发设置和生成份数上限', () => {
    for (const key of [
      'DEFAULT_GENERATION_CONCURRENCY',
      'GENERATION_COUNT_MAX',
      'generationConcurrencySchema',
      'generationConcurrencySettingsSchema',
      'updateGenerationConcurrencySchema',
    ]) {
      expect(domain).not.toHaveProperty(key);
    }
  });

  it('整份画布可保存并恢复超过 20 个有序的独立目标', () => {
    const count = 100;
    const nodes = Array.from({ length: count }, (_, index) => ({
      id: 'target-' + index,
      type: 'image',
      position: { x: index * 440, y: 0 },
      data: {
        label: '图片 ' + index,
        mediaType: 'image',
        mode: 'generate',
        generationCount: index === 0 ? count : 1,
        generationBatch: { id: 'batch', rootNodeId: 'target-0', index },
      },
    }));
    const canvas = { revision: 1, nodes, edges: [] };
    expect(domain.canvasDocumentSchema.parse(JSON.parse(JSON.stringify(canvas)))).toEqual(canvas);
  });
});
