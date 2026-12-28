import { describe, expect, it } from 'vitest';
import { formatCanvasBalance, formatCanvasPrice } from './canvas-price-display';

describe('画布余额显示', () => {
  it.each([
    [1234.5, '1,235 积分', '12.35 元'],
    [125_000, '125,000 积分', '1,250.00 元'],
    [1, '1 积分', '0.01 元'],
    [0, '0 积分', '0.00 元'],
    [-0.1, '0 积分', '0.00 元'],
    [-250, '-250 积分', '-2.50 元'],
  ])('%s 积分可按两种单位显示', (balance, creditsLabel, yuanLabel) => {
    expect(formatCanvasBalance(balance, 'credits')).toBe(creditsLabel);
    expect(formatCanvasBalance(balance, 'yuan')).toBe(yuanLabel);
  });

  it('无效余额返回空字符串', () => {
    expect(formatCanvasBalance(Number.NaN, 'yuan')).toBe('');
    expect(formatCanvasBalance(Number.POSITIVE_INFINITY, 'credits')).toBe('');
  });
});

describe('画布报价显示', () => {
  it.each([
    ['15积分/秒', '0.15元/秒'],
    ['15 – 25 积分 / 秒', '0.15 – 0.25 元 / 秒'],
    ['550–900积分/条', '5.50–9.00元/条'],
    ['100-200积分/次', '1.00-2.00元/次'],
    ['100～200积分/张', '1.00～2.00元/张'],
    ['1,250 至 125,000 积分 / 条', '12.50 至 1,250.00 元 / 条'],
    [
      '720p 单价 15 积分 / 秒 × 15 秒 · 参考视频附加 +10 积分 / 秒',
      '720p 单价 0.15 元 / 秒 × 15 秒 · 参考视频附加 +0.10 元 / 秒',
    ],
    ['输入 12 积分 · 输出 40 积分 / 1M', '输入 0.12 元 · 输出 0.40 元 / 1M'],
    [
      '预计 12.5积分起，历史价格 ¥0.12 / 秒和 12.50元/条',
      '预计 0.13元起，历史价格 ¥0.12 / 秒和 12.50元/条',
    ],
    ['每秒5积分，每条100积分', '每秒0.05元，每条1.00元'],
    ['未报价 · 4K · 16:9 · ¥0.15 – ¥0.25 / 秒', '未报价 · 4K · 16:9 · ¥0.15 – ¥0.25 / 秒'],
    ['¥ 0.50 – 100积分/条', '¥ 0.50 – 1.00元/条'],
    ['积分计费 · 1,00积分 · v2.4积分', '积分计费 · 1,00积分 · v2.4积分'],
  ])('显示 %s', (input, expected) => {
    expect(formatCanvasPrice(input, 'yuan')).toBe(expected);
    expect(formatCanvasPrice(input, 'credits')).toBe(input);
  });
});
