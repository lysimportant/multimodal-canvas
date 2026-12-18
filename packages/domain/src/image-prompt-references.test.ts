import { expect, it } from 'vitest';
import { imagePromptReferenceLabel } from './image-prompt-references.js';

it.each([
  ['gpt-image-2', 'Image 12'],
  ['gemini-3-pro-image-preview', 'Image 12'],
  ['nano-banana-2', 'Image 12'],
  ['doubao-seedream-4-5-251128', '图12'],
  ['bytedance/Seedream5.0', '图12'],
  ['doubao-seedance-2-0-260128', '图片12'],
  ['notseedream', 'Image 12'],
  [undefined, 'Image 12'],
])('图片模型 %s 按实际输入序号渲染', (model, token) => {
  expect(imagePromptReferenceLabel(model, 12)).toBe(token);
});
